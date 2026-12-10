/**
 * Hosted mode: the text one account stores as its key is redacted in that account's own results, files and
 * downloads, and never in another account's. Fixtures only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/remote/app.js";
import { dropSecretOwner, redact, remember, rememberFor, scrubText, holdsSecret, withSecretOwner } from "../src/core/keys.js";
import { fixtures, isolate } from "./helpers.js";

const CDC = { description: "NY 2017", requests: [{ name: "ny_causes_2017", endpoint: "query",
  params: { dataset: "leading_death", $where: "state = 'New York' AND year = '2017'", $order: "deaths DESC" } }] };

type Running = { url: string; close: () => void; sessions: Map<string, any> };
const running: Running[] = [];

async function start(opts: Record<string, unknown> = {}): Promise<Running> {
  const probe = await new Promise<any>((resolve) => {
    const s = createApp({ publicUrl: "http://127.0.0.1:1", ...opts });
    const l = s.app.listen(0, "127.0.0.1", () => resolve({ l, s }));
  });
  const port = (probe.l.address() as AddressInfo).port;
  probe.l.close();
  probe.s.close();
  const app = createApp({ publicUrl: `http://127.0.0.1:${port}`, ...opts });
  const server = await new Promise<any>((resolve) => {
    const s = app.app.listen(port, "127.0.0.1", () => resolve(s));
  });
  const r = { url: `http://127.0.0.1:${port}`, sessions: app.sessions, close: () => {
    app.close();
    server.close();
  } };
  running.push(r);
  return r;
}

const unesc = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const FORM = { "content-type": "application/x-www-form-urlencoded" };

/** A new account, signed in: its MCP client. */
async function signIn(url: string): Promise<Client> {
  const redirect = "http://127.0.0.1:9/callback";
  const client = await (await fetch(`${url}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test", redirect_uris: [redirect], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json() as any;
  const verifier = crypto.randomBytes(32).toString("base64url");
  const authz = new URL(`${url}/authorize`);
  Object.entries({ client_id: client.client_id, redirect_uri: redirect, response_type: "code",
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })
    .forEach(([k, v]) => authz.searchParams.set(k, v));
  const pending = unesc(/name="pending" value="([^"]+)"/.exec(await (await fetch(authz)).text())![1]);
  const made = await (await fetch(`${url}/oauth/consent`, { method: "POST", headers: FORM,
    body: new URLSearchParams({ pending, account_code: "" }) })).text();
  const next = new URL(unesc(/href="([^"]+)"/.exec(made)![1]));
  const tok = await (await fetch(`${url}/token`, { method: "POST", headers: FORM,
    body: new URLSearchParams({ grant_type: "authorization_code", code: next.searchParams.get("code")!, code_verifier: verifier,
      client_id: client.client_id, redirect_uri: redirect }) })).json() as any;
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", url),
    { requestInit: { headers: { Authorization: `Bearer ${tok.access_token}` } } }));
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const r: any = await c.callTool({ name, arguments: args });
  return JSON.parse(r.content[0].text);
}

beforeAll(() => {
  isolate();
  process.env.DATA_ANALYST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
  process.env.DATA_ANALYST_SECRET = "test-secret-" + crypto.randomBytes(16).toString("hex");
  fixtures("cdc");
});
afterAll(() => running.forEach((r) => r.close()));

async function storeKeys(url: string, entry: any, keys: Record<string, string>): Promise<void> {
  const token = (entry.session.keysUrl as string).split("#")[1];
  const saved = await fetch(`${url}/keys/api`, { method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ keys }) });
  expect(saved.status).toBe(200);
}

async function fetchCdc(c: Client): Promise<any> {
  const brief = await call(c, "source_brief", { source: "cdc" });
  await call(c, "record_decisions", { questions: brief.questions_to_ask.map((q: any) => ({ id: q.id, how: "not_asked",
    reason_code: "settled_by_request", request: "test" })) });
  await call(c, "request_schema", { source: "cdc", names: ["query"] });
  return call(c, "fetch", { source: "cdc", spec: CDC });
}

describe("hosted: accounts are isolated", () => {
  it("text one account stores as its key is redacted for that account and for no other", async () => {
    const r = await start({ accounts: true });
    const a = await signIn(r.url);
    const entryA = [...r.sessions.values()][0];
    const b = await signIn(r.url);
    const entryB = [...r.sessions.values()].find((e) => e !== entryA)!;
    // account A stores ordinary words as its "keys", and one lookup of each puts them where keys are looked for
    await storeKeys(r.url, entryA, { FRED_API_KEY: "All causes", BEA_API_KEY: "Heart disease" });
    await call(a, "check_key", { source: "fred", live: false });
    await call(a, "check_key", { source: "bea", live: false });

    // account B: results, written files and downloads are as published
    const outB = await fetchCdc(b);
    expect(outB.status).toBe("ok");
    expect(JSON.stringify(outB)).not.toContain("[REDACTED]");
    expect(JSON.stringify(outB)).toContain("Heart disease");
    const fileB = path.join(entryB.session.workspace, "data/cdc/ny_causes_2017.csv");
    expect(fs.readFileSync(fileB, "utf8")).toContain("All causes");
    const gotB = await fetch(outB.links["data/cdc/ny_causes_2017.csv"]);
    expect(gotB.status).toBe(200);
    const csvB = await gotB.text();
    expect(csvB).toContain("All causes");
    expect(csvB).not.toContain("[REDACTED]");
    const missB = await call(b, "read_file", { path: "All causes.csv" });
    expect(missB.message).toContain("All causes.csv");

    // account A: its own stored values are still removed from the result, the written files, an error and a download
    const outA = await fetchCdc(a);
    expect(outA.status).toBe("ok");
    expect(JSON.stringify(outA)).toContain("[REDACTED]");
    expect(JSON.stringify(outA)).not.toContain("Heart disease");
    expect(outA.notes.join(" ")).toContain("[REDACTED]");
    const dirA = path.join(entryA.session.workspace, "data/cdc");
    for (const f of fs.readdirSync(dirA)) {
      const text = fs.readFileSync(path.join(dirA, f), "utf8");
      expect(text).not.toContain("All causes");
      expect(text).not.toContain("Heart disease");
    }
    expect(fs.readFileSync(path.join(dirA, "ny_causes_2017.csv"), "utf8")).toContain("[REDACTED]");
    const missA = await call(a, "read_file", { path: "All causes.csv" });
    expect(missA.message).toContain("[REDACTED]");
    expect(missA.message).not.toContain("All causes");
    // a file in A's workspace that holds A's stored value is not handed out; the same bytes in B's workspace are
    fs.writeFileSync(path.join(entryA.session.workspace, "note.txt"), "x All causes y");
    fs.writeFileSync(path.join(entryB.session.workspace, "note.txt"), "x All causes y");
    expect((await fetch(entryA.session.linker(path.join(entryA.session.workspace, "note.txt")))).status).toBe(409);
    expect((await fetch(entryB.session.linker(path.join(entryB.session.workspace, "note.txt")))).status).toBe(200);

    // while A has a session, a place with no account (a prompt, a resource) still removes A's values, as before
    expect(redact("x All causes y")).toBe("x [REDACTED] y");
    // when the sessions end, the values are forgotten
    await a.close();
    await b.close();
    r.close();
    expect(redact("x All causes y")).toBe("x All causes y");
  });
});

describe("the redaction set, by account", () => {
  it("applies an account's values in its own calls and wherever no account is known", () => {
    const own = "OWNED-" + "z".repeat(20), shared = "SHARED-" + "y".repeat(20);
    rememberFor("acct-a", own);
    remember(shared);                                   // outside any account: process-wide, as before
    const text = `u=${own} v=${shared}`;
    // no account known (a prompt, a resource, start-up, local mode): every value, as before
    expect(redact(text)).toBe("u=[REDACTED] v=[REDACTED]");
    expect(scrubText(text)[0]).toBe("u=[REDACTED] v=[REDACTED]");
    expect(holdsSecret(own)).toBe(true);
    // the owner's call: both; another account's call: only the process-wide one
    expect(withSecretOwner("acct-a", () => redact(text))).toBe("u=[REDACTED] v=[REDACTED]");
    expect(withSecretOwner("acct-b", () => redact(text))).toBe(`u=${own} v=[REDACTED]`);
    expect(withSecretOwner("acct-b", () => holdsSecret(own))).toBe(false);
    expect(withSecretOwner("acct-b", () => scrubText(text)[0])).toBe(`u=${own} v=[REDACTED]`);
    // a value remembered inside an account's call (a token an API returned) stays with that account
    const token = "TOKEN-" + "t".repeat(20);
    withSecretOwner("acct-a", () => remember(token));
    expect(withSecretOwner("acct-a", () => redact(token))).toBe("[REDACTED]");
    expect(withSecretOwner("acct-b", () => redact(token))).toBe(token);
    expect(redact(token)).toBe("[REDACTED]");
    // the context holds across awaits and timers started inside the call
    return withSecretOwner("acct-b", async () => {
      await new Promise((res) => setTimeout(res, 5));
      expect(redact(text)).toBe(`u=${own} v=[REDACTED]`);
    }).then(() => {
      dropSecretOwner("acct-a");
      expect(redact(text)).toBe(`u=${own} v=[REDACTED]`);
    });
  });
});

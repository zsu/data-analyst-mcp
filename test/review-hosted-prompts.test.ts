/**
 * Hosted mode: the prompt, the playbook resources and progress lines are redacted as the session's account. Text one
 * account stored as its key is not cut out of the guide another account's model reads. Fixtures only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GUIDE_DIR, PACKS_DIR } from "../src/core/env.js";
import { createApp } from "../src/remote/app.js";
import { PROGRESS_BEAT_MS } from "../src/server.js";
import { fixtures, isolate } from "./helpers.js";

const closers: (() => void)[] = [];
const unesc = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const FORM = { "content-type": "application/x-www-form-urlencoded" };

async function start() {
  const probe = await new Promise<any>((resolve) => {
    const s = createApp({ publicUrl: "http://127.0.0.1:1", accounts: true });
    const l = s.app.listen(0, "127.0.0.1", () => resolve({ l, s }));
  });
  const port = (probe.l.address() as AddressInfo).port;
  probe.l.close();
  probe.s.close();
  const app = createApp({ publicUrl: `http://127.0.0.1:${port}`, accounts: true });
  const server = await new Promise<any>((resolve) => {
    const s = app.app.listen(port, "127.0.0.1", () => resolve(s));
  });
  closers.push(() => {
    app.close();
    server.close();
  });
  return { url: `http://127.0.0.1:${port}`, sessions: app.sessions };
}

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

beforeAll(() => {
  isolate();
  process.env.DATA_ANALYST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
  process.env.DATA_ANALYST_SECRET = "test-secret-" + crypto.randomBytes(16).toString("hex");
  fixtures("cdc");
});
afterAll(() => closers.forEach((f) => f()));

describe("hosted: prompts, resources and progress lines", () => {
  it("are redacted as the session's account, not with another account's stored text", async () => {
    const guide = fs.readFileSync(path.join(GUIDE_DIR, "WORKFLOW.md"), "utf8");
    const playbook = fs.readFileSync(path.join(PACKS_DIR, "cdc", "source.md"), "utf8");
    const P1 = "the agency", P2 = "of one dataset";
    expect(guide).toContain(P1);
    expect(playbook).toContain(P2);

    const r = await start();
    const a = await signIn(r.url);
    const entryA = [...r.sessions.values()][0];
    const b = await signIn(r.url);
    // account A stores phrases of the guide and of a playbook as its "keys", and has each looked up
    const token = (entryA.session.keysUrl as string).split("#")[1];
    const saved = await fetch(`${r.url}/keys/api`, { method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ keys: { FRED_API_KEY: P1, BEA_API_KEY: P2, CENSUS_API_KEY: "still working" } }) });
    expect(saved.status).toBe(200);
    for (const source of ["fred", "bea", "census"]) await a.callTool({ name: "check_key", arguments: { source, live: false } });

    const read = async (c: Client) => {
      const prompt: any = await c.getPrompt({ name: "analyze", arguments: { question: "How many?" } });
      const g: any = await c.readResource({ uri: "guide://workflow" });
      const s: any = await c.readResource({ uri: "source://cdc" });
      return { prompt: prompt.messages[0].content.text as string, guide: g.contents[0].text as string, source: s.contents[0].text as string };
    };
    // account B reads the files as they are
    const forB = await read(b);
    expect(forB.prompt).toBe(`${guide}\n\n---\n\nQuestion: How many?`);
    expect(forB.guide).toBe(guide);
    expect(forB.source).toBe(playbook);
    // account A's own stored values are still removed from what A reads
    const forA = await read(a);
    for (const text of [forA.prompt, forA.guide]) {
      expect(text).toContain("[REDACTED]");
      expect(text).not.toContain(P1);
    }
    expect(forA.source).toContain("[REDACTED]");
    expect(forA.source).not.toContain(P2);

    // the progress line a long call sends on a timer: B's is as written, A's has A's stored text removed
    const beat = PROGRESS_BEAT_MS.value;
    PROGRESS_BEAT_MS.value = 1;
    try {
      // rerun waits on a worker thread, which leaves time for the timer's lines
      const lines = async (c: Client) => {
        const got: string[] = [];
        await c.callTool({ name: "rerun", arguments: {} }, undefined, { onprogress: (p: any) => got.push(String(p.message)) });
        return got.filter((m) => / \(\d+ s\)$/.test(m));
      };
      const beatsB = await lines(b), beatsA = await lines(a);
      expect(beatsB.length).toBeGreaterThan(0);
      expect(beatsA.length).toBeGreaterThan(0);
      expect(beatsB.every((m) => m.startsWith("still working ("))).toBe(true);
      expect(beatsA.every((m) => m.startsWith("[REDACTED] ("))).toBe(true);
    } finally {
      PROGRESS_BEAT_MS.value = beat;
    }
    await a.close();
    await b.close();
  });
});

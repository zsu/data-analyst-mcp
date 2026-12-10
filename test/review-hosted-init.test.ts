/**
 * Hosted mode: a refused initialize leaves nothing behind.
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

describe("hosted: a refused initialize", () => {
  it("leaves no workspace folder behind", async () => {
    const r = await start();
    const root = process.env.DATA_ANALYST_OUT!;
    const before = fs.existsSync(root) ? fs.readdirSync(root).length : 0;
    const init = { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } };
    for (let i = 0; i < 5; i++) {
      // the transport refuses a client that does not accept an event stream (406): no session starts
      const res = await fetch(`${r.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(init) });
      expect(res.status).toBe(406);
    }
    expect(r.sessions.size).toBe(0);
    expect(fs.readdirSync(root).length).toBe(before);
  });
});

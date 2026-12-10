/**
 * A state file that is there but cannot be read is never taken for an empty store: nothing is saved over it, the
 * caller gets an error without a path, and the operator gets the file's name on stderr.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as store from "../src/remote/store.js";

let dir = "";
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
  process.env.DATA_ANALYST_STATE_DIR = dir;
  process.env.DATA_ANALYST_SECRET = "s".repeat(40);
});

/** Shorten a state file by a few bytes; returns [path, the damaged bytes]. */
function damage(name: string): [string, Buffer] {
  const f = path.join(dir, name);
  const cut = fs.readFileSync(f).subarray(0, fs.statSync(f).size - 5);
  fs.writeFileSync(f, cut);
  return [f, cut];
}

describe("hosted state files", () => {
  it("start empty when they do not exist yet", () => {
    expect(store.accountExists("nobody")).toBe(false);
    expect(store.getClient("none")).toBeUndefined();
    expect(store.getGrant("none", "access")).toBeNull();
  });

  it("a damaged accounts.json fails the request and is not overwritten", () => {
    const a = store.createAccount();
    store.setKeys(a.id, { FRED_API_KEY: "k".repeat(32) });
    const good = fs.readFileSync(path.join(dir, "accounts.json"));
    const [f, cut] = damage("accounts.json");
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const call of [() => store.createAccount(), () => store.setKeys(a.id, { BEA_API_KEY: "b".repeat(32) }),
        () => store.accountExists(a.id), () => store.accountByCode(a.code), () => store.keyNames(a.id),
        () => store.keyProvider(a.id)("FRED_API_KEY")]) {
        let message = "";
        try {
          call();
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message).toBe(store.STATE_UNREADABLE);
        expect(message).not.toContain(dir);
      }
      expect(fs.readFileSync(f).equals(cut)).toBe(true);              // left exactly as it was found
      expect(store.keyValues(a.id)).toEqual([]);                      // the session sweep never throws
      // the operator is told which file, once, without its contents
      expect(err.mock.calls.length).toBe(1);
      expect(String(err.mock.calls[0][0])).toContain(f);
      expect(String(err.mock.calls[0][0])).not.toContain(cut.toString("utf8").slice(0, 40));
    } finally {
      err.mockRestore();
    }
    // repaired: the account and its key are still there
    fs.writeFileSync(f, good);
    expect(store.keyNames(a.id)).toEqual(["FRED_API_KEY"]);
  });

  it("a damaged grants.json or clients.json fails the same way and is not overwritten", () => {
    store.putGrant("tok-1", { kind: "access", client: "c", account: "a", exp: Date.now() / 1000 + 600 });
    store.putClient({ client_id: "c1", redirect_uris: ["http://127.0.0.1:9/cb"] });
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const [g, gcut] = damage("grants.json");
      for (const call of [() => store.putGrant("tok-2", { kind: "access", client: "c", account: "a", exp: Date.now() / 1000 + 600 }),
        () => store.getGrant("tok-1", "access"), () => store.dropGrant("tok-1")]) expect(call).toThrow(store.STATE_UNREADABLE);
      expect(fs.readFileSync(g).equals(gcut)).toBe(true);
      const [c, ccut] = damage("clients.json");
      for (const call of [() => store.putClient({ client_id: "c2" }), () => store.getClient("c1")]) expect(call).toThrow(store.STATE_UNREADABLE);
      expect(fs.readFileSync(c).equals(ccut)).toBe(true);
    } finally {
      err.mockRestore();
    }
  });
});

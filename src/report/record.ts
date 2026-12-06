/**
 * The audit record: every audit_answer and audit_report call writes what it checked, and on what each pass rests, to
 * <workspace>/audit/<UTC time>-<answer|report>.json, and the same to audit/latest-<answer|report>.json. A reader can
 * then tell which answer (its SHA-256) passed which checks, against which files, with which server version, and
 * whether the replication was run. The record holds no key: its text goes through redact.
 */
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../core/env.js";
import { redact } from "../core/keys.js";
import { CHECKSUMS, checksumProblems, sha256 } from "../core/package.js";
import type { AuditTrail, Result } from "./method_audit.js";

export const AUDIT_DIR = "audit";

let VERSION: string | null = null;
/** The server version, from the package's own package.json (src/server.ts imports this layer, so not from there). */
export function serverVersion(): string {
  if (VERSION === null) {
    try {
      VERSION = String(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version ?? "unknown");
    } catch {
      VERSION = "unknown";
    }
  }
  return VERSION;
}

/** Workspace files under dir (relative, "/"), not following links; only names passing keep. */
function filesIn(base: string, dir: string, keep: (rel: string) => boolean, deep = false): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(base, rel);
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory() && deep) walk(r);
      else if (e.isFile() && keep(r)) out.push(r);
    }
  };
  walk(dir);
  return out.sort();
}

/** The SHA-256 of every file an audit of this kind reads (those that exist). */
export function auditedFiles(base: string, kind: "answer" | "report"): Record<string, string> {
  const top = kind === "answer" ? ["answer.md", "facts.json", "decisions.json"]
    : ["report.json", "report.html", "facts.json", "decisions.json", "replication_package.zip"];
  const rels = [...top.filter((f) => fs.existsSync(path.join(base, f)) && fs.lstatSync(path.join(base, f)).isFile()),
    ...filesIn(base, "data", (r) => r.toLowerCase().endsWith(".csv"), true),
    ...filesIn(base, "exhibits", (r) => r.toLowerCase().endsWith(".csv") || r === "exhibits/lineage.json"),
    ...filesIn(base, "published", (r) => r.toLowerCase().endsWith(".csv")),
    ...filesIn(base, "references", () => true)];
  return Object.fromEntries(rels.map((r) => [r, sha256(path.join(base, r))]));
}

/** Per data folder: verified (checksums.json matches), its problems, or not verifiable (no record). */
export function dataFolders(base: string): Record<string, { status: string; problems?: string[] }> {
  const d = path.join(base, "data");
  const out: Record<string, { status: string; problems?: string[] }> = {};
  for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
    if (!e.isDirectory()) continue;
    const p = checksumProblems(path.join(d, e.name));
    out[e.name] = p === null ? { status: `not verifiable (no ${CHECKSUMS})` } : p.length ? { status: "changed", problems: p }
      : { status: "verified" };
  }
  return out;
}

export type RecordInfo = { record: string; latest: string; answer_sha256?: string };

/** Write the record of one audit call; returns its path, the stable latest-<kind>.json path and the answer's hash. */
export function writeAuditRecord(base: string, kind: "answer" | "report", o: { results: Result[]; trail: AuditTrail;
  verdict: string; passed: boolean; rerun: boolean; online: boolean }): RecordInfo {
  const now = new Date();
  const files = auditedFiles(base, kind);
  const rec = {
    tool: `audit_${kind}`, server_version: serverVersion(), timestamp: now.toISOString(), verdict: o.verdict, passed: o.passed,
    replication: o.rerun ? "run" : "not run", links: o.online ? "requested" : "not requested",
    ...(kind === "answer" && files["answer.md"] ? { answer_sha256: files["answer.md"] } : {}),
    files, data_folders: dataFolders(base),
    checks: o.results.map(([check, ok, message]) => ({ check, status: ok ? "PASS" : "FAIL", message })),
    bases: o.trail.bases, notes: o.trail.notes,
  };
  const dir = path.join(base, AUDIT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  let name = `${stamp}-${kind}.json`;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${stamp}-${kind}-${i}.json`;
  const text = redact(JSON.stringify(rec, null, 2)) + "\n";
  fs.writeFileSync(path.join(dir, name), text, "utf8");
  fs.writeFileSync(path.join(dir, `latest-${kind}.json`), text, "utf8");
  return { record: path.join(dir, name), latest: path.join(dir, `latest-${kind}.json`),
    ...(rec.answer_sha256 ? { answer_sha256: rec.answer_sha256 } : {}) };
}

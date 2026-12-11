/** The report tools. server.ts registers every entry of TOOLS. */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { rerunWaitMs, RerunPending, startRerun } from "../analysis/rerun_job.js";
import { fail } from "../envelope.js";
import type { Session } from "../session.js";
import type { ToolDef } from "../toolkit.js";
import * as AA from "./audit_answer.js";
import * as AR from "./audit_report.js";
import { findDeep } from "../adapters/index.js";
import { load, packIds } from "../core/packs.js";
import { build, BuildError, type ReproduceHook } from "./build_report.js";
import { newTrail, withTrail, type Result } from "./method_audit.js";
import { writeAuditRecord } from "./record.js";
import { SourceError } from "./policyset.js";
import { scanWorkspace } from "./scan_secrets.js";
import { styleCheck } from "./style_check.js";

/** The checks a result lists: the failures only (the report lines already count each check), every one when verbose. */
const checks = (results: Result[], verbose = false) => results.filter(([, ok]) => verbose || !ok)
  .map(([check, ok, message]) => ({ check, status: ok ? "PASS" : "FAIL", message }));
const counts = (results: Result[]) => ({ pass: results.filter(([, ok]) => ok).length, fail: results.filter(([, ok]) => !ok).length });

/** Set `value` at a dotted path of `obj` ("sections.0.body"), making objects (or arrays, for a numeric next key). */
export function setPath(obj: any, dotted: string, value: unknown): void {
  const keys = dotted.split(".").filter((k) => k !== "");
  if (!keys.length) throw fail("invalid_request", `patch key ${JSON.stringify(dotted)} is empty`, "Give a dotted path, e.g. \"sections.0.body\".");
  if (keys.some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) {
    throw fail("invalid_request", `patch key ${JSON.stringify(dotted)} is not allowed`, "Use the report's own keys.");
  }
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = Array.isArray(cur) ? Number(keys[i]) : keys[i];
    if (Array.isArray(cur) && (!Number.isInteger(k) || (k as number) < 0)) {
      throw fail("invalid_request", `patch key ${JSON.stringify(dotted)}: ${keys[i]} is not a list index`, "Use a number for a list position.");
    }
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== "object") cur[k] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    cur = cur[k];
  }
  const last = keys[keys.length - 1];
  if (value === null) {
    if (Array.isArray(cur)) cur.splice(Number(last), 1);
    else delete cur[last];
  } else {
    cur[Array.isArray(cur) ? Number(last) : last] = value;
  }
}

/** At most this many style issues come back with a build (the score covers them all; style_check lists every one). */
const BUILD_STYLE_ISSUES = 15;

function readReport(s: Session): any {
  const p = path.join(s.workspace, "report.json");
  if (!fs.existsSync(p)) {
    throw fail("not_found", "report.json is not in the workspace", "Call build_report with the report object first. If " +
      "build_report already ran in this conversation, the server restarted in a new workspace: call open_workspace " +
      "(no arguments lists the earlier ones) and reopen that one, then call this tool again.");
  }
  try {
    return JSON.parse(fs.readFileSync(p, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    throw fail("invalid_request", `report.json is not valid JSON: ${(e as Error).message}`, "Call build_report with a valid report object.");
  }
}

/** A rerun still replaying when the call must answer: the model calls the same tool again. */
export function pending(e: RerunPending, tool: string): never {
  throw fail("in_progress", e.message + " (nothing was audited yet: the result comes with the replay)",
    `Call ${tool} again with the same arguments in about 30 seconds: it waits on this same replay (it does not start ` +
    "another) and answers at once when the replay is done. Do not change the workspace meanwhile: that starts the " +
    "replay over. Tell the user the audit is still running.", { retry_after_s: 30 });
}

/** Start the background rerun now, so it runs while the other checks do; returns when the call stops waiting. */
export function rerunDeadline(s: Session, rerun?: boolean): number | undefined {
  if (!rerun) return undefined;
  const until = Date.now() + rerunWaitMs();
  startRerun(s.workspace);
  return until;
}

async function guarded<T>(fn: () => Promise<T> | T, tool = "the tool"): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof RerunPending) pending(e, tool);
    if (e instanceof BuildError || e instanceof SourceError) {
      throw fail("invalid_request", e.message, "Fix report.json, the facts or the workspace as the message says, then call the tool again.");
    }
    if (e instanceof SyntaxError) {
      throw fail("invalid_request", `a workspace JSON file is not valid: ${e.message}`,
        "Rewrite the file the message names (record_decisions, facts) and call the tool again.");
    }
    throw e;
  }
}

export async function auditAnswerTool(s: Session, a: { answer: string; online?: boolean; rerun?: boolean; verbose?: boolean }) {
  if (typeof a.answer !== "string" || !a.answer.trim()) {
    throw fail("invalid_request", "answer is empty", "Pass the reply exactly as you will send it to the user.");
  }
  const p = path.join(s.workspace, "answer.md");
  fs.writeFileSync(p, a.answer.endsWith("\n") ? a.answer : a.answer + "\n", "utf8");
  const until = rerunDeadline(s, a.rerun);
  return guarded(async () => {
    const trail = newTrail();                     // this call's own notes and bases (concurrent audits never mix)
    const results = await withTrail(trail, () => AA.audit(s.workspace, !!a.online, !!a.rerun, until));
    const out = AA.printed(results, AA.CHECKS, a.answer, trail.notes, { bases: trail.bases, rerun: !!a.rerun });
    const rec = writeAuditRecord(s.workspace, "answer", { results, trail, verdict: out.verdict, passed: out.passed,
      rerun: !!a.rerun, online: !!a.online });
    return { status: "ok", summary: out.verdict, passed: out.passed, replication: a.rerun ? "run" : "not run",
      check_counts: counts(results), checks: checks(results, a.verbose), report: out.lines.join("\n"),
      audit_record: rec.record, answer_sha256: rec.answer_sha256, files: [p, rec.record, rec.latest], notes: [...trail.notes],
      next: out.passed ? "Send the answer exactly as audited (with every disclosure line it carries)." +
        (a.rerun ? "" : " The replication was not run: call again with rerun: true before calling the answer replicated.")
        : "Fix every FAIL (each message says what to do), then call audit_answer again with the revised reply. Never send an answer that failed." };
  }, "audit_answer");
}

/** The deep packs' own reproduce scripts (IPUMS: submit and download an extract), loaded before the build. */
async function reproduceHooks(): Promise<Record<string, ReproduceHook>> {
  const out: Record<string, ReproduceHook> = {};
  for (const id of packIds().filter((x) => findDeep(x))) {
    try {
      const p = await load(id);
      const hook = p.deep?.writeReproduce;
      if (hook) out[id] = (spec, dir) => hook(spec, dir, p);
    } catch {
      // a pack that does not load has no scripts to add: the build falls back to its manual bundle
    }
  }
  return out;
}

export async function buildReportTool(s: Session, a: { report?: any; patch?: Record<string, unknown> }) {
  const given = a.report !== undefined && a.report !== null;
  if (given && (typeof a.report !== "object" || Array.isArray(a.report))) {
    throw fail("invalid_request", "report must be a report.json object", "Pass the report as an object (title, sections, exhibits, ...).");
  }
  if (a.patch !== undefined && (!a.patch || typeof a.patch !== "object" || Array.isArray(a.patch))) {
    throw fail("invalid_request", "patch must be an object {\"dotted.path\": value}", 'For example {"sections.0.body": "..."}; null removes a key.');
  }
  // no report: rebuild from the workspace's report.json (after a patch, or as it is)
  const R = given ? a.report : readReport(s);
  for (const [k, v] of Object.entries(a.patch || {})) setPath(R, k, v);
  const p = path.join(s.workspace, "report.json");
  fs.writeFileSync(p, JSON.stringify(R, null, 2), "utf8");
  const hooks = await reproduceHooks();
  return guarded(() => {
    const r = build(p, undefined, hooks);
    const st = styleCheck(R);
    return { status: "ok", summary: { mode: r.mode, sources: r.sources, exhibits: r.exhibits, facts_cited: r.facts_cited,
      bytes: r.bytes, external_refs: r.external_refs, package_members: r.package.members, left_out: r.package.left_out,
      notices: r.notices },
      style: { summary: st.summary, passed: st.pass, score: st.score, target: st.target,
        issues: st.issues.slice(0, BUILD_STYLE_ISSUES),
        ...(st.issues.length > BUILD_STYLE_ISSUES ? { more_issues: st.issues.length - BUILD_STYLE_ISSUES } : {}) },
      files: [r.report, r.package.file, p], notes: r.notes,
      next: (st.pass ? "" : "Fix the style issues with patch (build_report with patch only, not the whole report). ") +
        "Call audit_report (rerun: true) before handing the report to the user; fix every FAIL with patch and rebuild." };
  });
}

export async function auditReportTool(s: Session, a: { online?: boolean; rerun?: boolean; verbose?: boolean }) {
  readReport(s);
  const until = rerunDeadline(s, a.rerun);
  return guarded(async () => {
    const trail = newTrail();
    const results = await withTrail(trail, () => AR.audit(path.join(s.workspace, "report.json"), undefined, !!a.online, !!a.rerun, until));
    const out = AA.printed(results, AR.CHECKS, "", trail.notes, { bases: trail.bases, rerun: !!a.rerun });
    const rec = writeAuditRecord(s.workspace, "report", { results, trail, verdict: out.verdict, passed: out.passed,
      rerun: !!a.rerun, online: !!a.online });
    return { status: "ok", summary: out.verdict, passed: out.passed, replication: a.rerun ? "run" : "not run",
      check_counts: counts(results), checks: checks(results, a.verbose), report: out.lines.join("\n"),
      audit_record: rec.record, files: [path.join(s.workspace, "report.html"), rec.record, rec.latest], notes: [...trail.notes],
      next: out.passed ? "Hand the report and replication_package.zip to the user." +
        (a.rerun ? "" : " The replication was not run: call again with rerun: true before calling the report replicated.")
        : "Fix every FAIL (build_report with patch, or with no report after editing facts or exhibits), then audit_report again." };
  }, "audit_report");
}

export function styleCheckTool(s: Session, a: { report?: any; min?: number }) {
  const R = a.report && typeof a.report === "object" ? a.report : readReport(s);
  const r = styleCheck(R, a.min);
  return { status: "ok", summary: r.summary, passed: r.pass, score: r.score, target: r.target, sentences: r.sentences,
    compliant: r.compliant, issues: r.issues, files: [], notes: [] };
}

export function scanSecretsTool(s: Session, a: { sources?: string[] }) {
  const r = scanWorkspace(s.workspace, a.sources);
  return { status: "ok", summary: r.message, passed: r.ok, files_scanned: r.files, hits: r.hits, files: [], notes: [] };
}

export const TOOLS: ToolDef[] = [
  {
    name: "audit_answer",
    title: "Audit a quick answer",
    description: "The release gate for a quick answer: call it with the reply exactly as you will send it, after the facts, " +
      "decisions, references (cite) and exhibits/benchmark.csv are in the workspace. It saves the reply as answer.md and " +
      "checks that every number in it is a registered fact as its format prints it (or a credited published figure, or in " +
      "decisions.json audit_allow), that directions, years, rows and names match those facts, that a bound (\"more than\", " +
      "\"under\") holds for its fact and a table cell is in the unit its column header states, that dollar comparisons " +
      "across years state nominal or real, the method record (questions, literature, disclosures, references opened, " +
      "assumptions, sensitivity, data needs, benchmark), provenance, links (online: true requests them) and secrets; " +
      "rerun: true replays every exhibit recipe and fact. Returns one line per check, the failures with their messages " +
      "(verbose: every check), what the passes rest on beyond fetched data, whether the replication ran, and \"AUDIT " +
      "PASSED\" only when nothing fails; each call writes an audit record (audit/latest-answer.json, with the answer's " +
      "SHA-256). Send the answer only after it passes.",
    inputSchema: {
      answer: z.string().describe("The reply as it will be sent (Markdown)"),
      online: z.boolean().optional().describe("Also request every external link"),
      rerun: z.boolean().optional().describe("Replay every exhibit recipe and recompute every fact"),
      verbose: z.boolean().optional().describe("List every check, not only the failures"),
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    handler: auditAnswerTool,
  },
  {
    name: "build_report",
    title: "Build the report",
    description: "Build a self-contained HTML report or paper (report.html) and replication_package.zip from a report.json " +
      "object (mode report: an exhibit chartbook; mode paper: prose-led). Facts are cited as {{name}} or {{name|fmt}}, " +
      "references as [@id], footnotes as [^n]; exhibits name a CSV in exhibits/ and a chart {type, x, y, series, ...}. " +
      "Each source's notices, Data Vintage block and redistribution rules are applied (microdata and withheld rows never " +
      "enter the ZIP). Every report.json key (chart types and options, cover, notes_page, footnote scoping, clearance, " +
      "replication) is listed in guide(\"report_schema\"); guide(\"report\") is the short form. Send the report once: " +
      "later fixes are a patch (no report: the workspace's report.json is rebuilt). Returns the paths and the style " +
      "score with the sentences to fix; call audit_report next.",
    inputSchema: {
      report: z.record(z.string(), z.any()).optional().describe("The report.json object (title, mode, sources, at_a_glance, " +
        "sections, exhibits, methods, ...). Default: the workspace's report.json"),
      patch: z.record(z.string(), z.any()).optional().describe('Changes by dotted path, e.g. {"sections.0.body": "...", ' +
        '"exhibits.1.title": "..."}; null removes a key'),
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    handler: buildReportTool,
  },
  {
    name: "audit_report",
    title: "Audit the report",
    description: "The release gate for a report built with build_report: facts, hand-typed numbers, exhibits, links (online: " +
      "true requests them), the page (up to date, disclaimer, nothing external, no raw markup), vintage, each source's " +
      "notices and audit hooks, clearances, secrets, style, chartbook structure, the method record, benchmarks and the " +
      "replication package; rerun: true replays every exhibit recipe and fact. Returns one line per check, the failures " +
      "with their messages (verbose: every check), what the passes rest on beyond fetched data, whether the replication " +
      "ran, and \"AUDIT PASSED\" only when nothing fails; each call writes an audit record (audit/latest-report.json).",
    inputSchema: {
      online: z.boolean().optional().describe("Also request every external link"),
      rerun: z.boolean().optional().describe("Replay every exhibit recipe and recompute every fact"),
      verbose: z.boolean().optional().describe("List every check, not only the failures"),
    },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    handler: auditReportTool,
  },
  {
    name: "style_check",
    title: "Check the report's style",
    description: "Lint the prose of report.json (or the report object given) against the house style guide: percent in " +
      "words, no first person, small numbers spelled out, plain words, sentence length. Returns the score (percent of " +
      "sentences with no issue; target 90) and every sentence with its issues. Nothing is written into the report. " +
      "build_report already returns the score and the first issues.",
    inputSchema: {
      report: z.record(z.string(), z.any()).optional().describe("A report.json object; default: the workspace's report.json"),
      min: z.number().optional().describe("The target score (default 90)"),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: styleCheckTool,
  },
  {
    name: "scan_secrets",
    title: "Scan for keys",
    description: "Check every workspace file (and every member of a ZIP) for an API key or credential: the value of any key " +
      "this server can find, key-shaped assignments and URL parameters, and for sources that echo keys any 32-hex token. " +
      "Lists file names and line numbers only, never values. Both audits run it too.",
    inputSchema: {
      sources: z.array(z.string()).optional().describe("Source ids used (default: the data/<id>/ folders)"),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: scanSecretsTool,
  },
];

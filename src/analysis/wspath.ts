/**
 * Workspace paths for the analysis tools: every path a model names (an input, a fact's table, a CSV to write) is
 * read and written through here.
 *
 *   reading   the file must be inside the workspace also after symlinks are followed, and not a place secrets live
 *             (core/guard.ts workspaceFile)
 *   writing   no part of the path inside the workspace may be a symlink (a link could point the write anywhere),
 *             the folder must resolve inside the workspace, and the file is written to a new file then renamed into
 *             place (a hard link to a file elsewhere is replaced, never written through)
 *   scrubbing text written from what a model typed (a table's rows, a page's text, a recipe, a label) has every
 *             known key replaced with [REDACTED] before it is written (so a recorded hash is of the file as saved),
 *             as package.write does for fetched files, and the result says so
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inside, secretPlace, workspaceFile } from "../core/guard.js";
import { scrubText } from "../core/keys.js";

function real(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Why a workspace-relative path may not be read, or "" when it may. */
export function readProblem(workspace: string, rel: string): string {
  const abs = path.resolve(workspace, rel);
  if (!inside(abs, workspace)) return "it is outside the workspace";
  if (!workspaceFile(rel, workspace)) {
    return secretPlace(abs) ? "it is where keys or credentials are kept" : "it leads outside the workspace (a symlink)";
  }
  return "";
}

/** Why a workspace-relative path may not be written, or "" when it may. */
export function writeProblem(workspace: string, rel: string): string {
  const abs = path.resolve(workspace, rel);
  if (!inside(abs, workspace) || abs === path.resolve(workspace)) return "it is outside the workspace";
  const parts = path.relative(path.resolve(workspace), abs).split(path.sep);
  let cur = path.resolve(workspace);
  for (const p of parts) {
    cur = path.join(cur, p);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;                                            // not there yet: made as a plain folder or file
    }
    if (st.isSymbolicLink()) return `${path.relative(workspace, cur).replaceAll("\\", "/")} is a symlink`;
  }
  let dir = path.dirname(abs);
  while (!fs.existsSync(dir) && inside(dir, workspace)) dir = path.dirname(dir);
  if (!inside(real(dir), real(workspace))) return "it leads outside the workspace";
  if (secretPlace(abs)) return "it is where keys or credentials are kept";
  return "";
}

/** Write a file at a workspace-relative path (checked by writeProblem; `fail` makes the caller's own error). */
export function writeWorkspaceFile(workspace: string, rel: string, data: string | Buffer, fail: (msg: string) => Error): string {
  const why = writeProblem(workspace, rel);
  if (why) throw fail(`will not write ${rel.replaceAll("\\", "/")}: ${why}`);
  const abs = path.resolve(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const again = writeProblem(workspace, rel);            // the folders made just now are plain folders
  if (again) throw fail(`will not write ${rel.replaceAll("\\", "/")}: ${again}`);
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx" });
    fs.renameSync(tmp, abs);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return abs;
}

/** Text with every known key replaced, before it is written: [text, changed]. */
export function scrubbed(text: string): [string, boolean] {
  return scrubText(text);
}

/** The note a result carries when a written file held a key. */
export const redactedNote = (files: string[]) => `A key in what was written was replaced with [REDACTED] in ${files.join(", ")}: ` +
  "never put an API key in a tool's arguments.";

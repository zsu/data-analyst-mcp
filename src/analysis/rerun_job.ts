/**
 * The rerun as a background job, so a tool call returns before its client gives up waiting (a chat that reaches
 * this server through the desktop app waits 60 s; replaying a state's PUMS recipes can take minutes).
 *
 *   one job per workspace, keyed by a fingerprint of the files the rerun reads (facts, lineage, exhibits, data,
 *   published): a call while it runs waits on that same job; a call after it finished gets its result at once;
 *   a call after those files changed stops the old job and starts a new one.
 *   The job runs in a worker thread (the server keeps answering meanwhile); where no worker can start, inline.
 *   awaitRerun waits until a deadline, then throws RerunPending: the tool says "call again".
 *   DATA_ANALYST_RERUN_INLINE=1: every call replays in this thread, nothing kept (tests that stub the rerun).
 *
 * One hosted process serves many workspaces, so the workers share one memory budget: at most rerunWorkerLimit()
 * replay at once (DATA_ANALYST_RERUN_WORKERS, default 2), each with an equal share of rerunHeapMb(); the others wait
 * in a queue, in order (a call meanwhile gets the same "in progress" answer). A finished job's result is kept for
 * DATA_ANALYST_RERUN_KEEP_S (default 30 minutes) and then dropped; dropRerunJobs(workspace) stops and drops a
 * workspace's job at once (the hosted server calls it when a session ends).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import { Worker } from "node:worker_threads";
import { progress } from "../core/context.js";
import { rerunWorkspace, type RerunResult } from "./rerun.js";

/** How long a tool call waits for the rerun before answering "in progress" (seconds; under the 60 s clients wait). */
export function rerunWaitMs(): number {
  const v = Number(process.env.DATA_ANALYST_RERUN_WAIT_S);
  return (Number.isFinite(v) && v >= 0 ? v : 45) * 1000;
}

const inlineOnly = () => process.env.DATA_ANALYST_RERUN_INLINE === "1";

export class RerunPending extends Error {
  constructor(public elapsedS: number, public queued = false) {
    super(queued
      ? `the rerun is waiting for other replays on this server to finish (${elapsedS} s so far); it starts on its own`
      : `the rerun is still replaying the exhibit recipes (${elapsedS} s so far); it continues in the background`);
  }
}

type Job = { ws: string; stamp: string; created: number; started: number; worker?: Worker; done: Promise<void>;
  resolve: () => void; result?: RerunResult; error?: string; finished?: number; running?: boolean; queued?: boolean;
  stopped?: boolean; drop?: NodeJS.Timeout };
const JOBS = new Map<string, Job>();
/** Jobs waiting for a free worker, oldest first. */
const QUEUE: Job[] = [];
let running = 0;

/** At most this many rerun workers at once in this process (DATA_ANALYST_RERUN_WORKERS, default 2), and no more than
 * the heap budget gives 256 MB each. */
export function rerunWorkerLimit(): number {
  const v = Number(process.env.DATA_ANALYST_RERUN_WORKERS);
  const want = Number.isInteger(v) && v >= 1 ? v : 2;
  return Math.max(1, Math.min(want, Math.floor(rerunHeapMb() / 256)));
}

/** One worker's heap (MB): an equal share of the budget, so the workers running at once stay within it. */
export function rerunWorkerHeapMb(): number {
  return Math.max(256, Math.floor(rerunHeapMb() / rerunWorkerLimit()));
}

/** How long a finished job's result is kept (ms). */
function keepMs(): number {
  const v = Number(process.env.DATA_ANALYST_RERUN_KEEP_S);
  return (Number.isFinite(v) && v >= 0 ? v : 1800) * 1000;
}

/** Rerun jobs now: running, waiting and kept (tests and the hosted server's status). */
export function rerunJobCounts(): { running: number; queued: number; kept: number } {
  return { running, queued: QUEUE.length, kept: [...JOBS.values()].filter((j) => j.finished !== undefined).length };
}

const READ = ["facts.json", "exhibits", "data", "published"];

/** Every file the rerun reads: path, size and modification time, and the content of files under 5 MB (a quick
 * same-size edit keeps its size and can keep its time stamp). */
export function workspaceStamp(ws: string): string {
  const h = createHash("sha256");
  const walk = (rel: string) => {
    const abs = path.join(ws, rel);
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(abs).sort()) walk(path.join(rel, f));
    } else {
      h.update(`${rel}\u0000${st.size}\u0000${st.mtimeMs}\n`);
      if (st.size < 5 << 20) h.update(fs.readFileSync(abs));
    }
  };
  READ.forEach(walk);
  return h.digest("hex");
}

/** The heap budget of all rerun workers together (MB): DATA_ANALYST_RERUN_HEAP_MB, else 60 percent of the memory this
 * process may use (a container's limit when it has one), at least the server's own heap limit. Node's default heap
 * follows the machine's memory (about 2 GB in a small container), and replaying a state's PUMS recipes can need more.
 * Each worker gets rerunWorkerHeapMb(), its share. */
export function rerunHeapMb(): number {
  const set = Number(process.env.DATA_ANALYST_RERUN_HEAP_MB);
  if (Number.isFinite(set) && set >= 256) return Math.floor(set);
  const own = Math.floor(v8.getHeapStatistics().heap_size_limit / 1048576);
  const cap = (process as any).constrainedMemory?.() || 0;
  const mem = cap > 0 && cap < os.totalmem() ? cap : os.totalmem();
  return Math.max(own, Math.floor((mem * 0.6) / 1048576));
}

function workerFile(): { url: URL; execArgv: string[] } {
  const ts = import.meta.url.endsWith(".ts"); // run from the sources (tests, tsx): the worker needs the same loader
  return { url: new URL(ts ? "./rerun_worker.ts" : "./rerun_worker.js", import.meta.url), execArgv: ts ? ["--import", "tsx"] : [] };
}

/** A job is done: free its worker slot, keep its result for a while, and start the next one waiting. */
function finish(job: Job): void {
  if (job.finished !== undefined) return;
  job.finished = Date.now();
  job.worker = undefined;
  if (job.running) {
    job.running = false;
    running--;
  }
  const i = QUEUE.indexOf(job);
  if (i >= 0) QUEUE.splice(i, 1);
  job.queued = false;
  job.drop = setTimeout(() => {
    if (JOBS.get(job.ws) === job) JOBS.delete(job.ws);
  }, keepMs());
  job.drop.unref();
  job.resolve();
  pump();
}

/** Start waiting jobs while workers are free. */
function pump(): void {
  while (running < rerunWorkerLimit() && QUEUE.length) launch(QUEUE.shift()!);
}

function launch(job: Job): void {
  const ws = job.ws;
  job.queued = false;
  job.running = true;
  job.started = Date.now();
  running++;
  const inline = async () => {
    try {
      job.result = await rerunWorkspace(ws);
    } catch (e) {
      job.error = e instanceof Error ? e.message : String(e);
    }
  };
  let w: Worker;
  const heap = rerunWorkerHeapMb();
  try {
    const f = workerFile();
    w = new Worker(f.url, { workerData: { workspace: ws }, execArgv: f.execArgv,
      resourceLimits: { maxOldGenerationSizeMb: heap } });
  } catch {
    void inline().then(() => finish(job));
    return;
  }
  job.worker = w;
  let answered = false;
  w.on("message", (m: { result?: RerunResult; error?: string }) => {
    answered = true;
    job.result = m.result;
    job.error = m.error;
    void w.terminate();
    finish(job);
  });
  w.on("error", (e: any) => {
    if (answered) return;
    answered = true;
    // only a worker that could not load (no file, no loader) replays here instead; never one that ran out of
    // memory: the same replay in the server's own thread would take the whole server down
    if (/ERR_WORKER_(PATH|INIT_FAILED|INVALID_EXEC_ARGV)|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|Cannot find (module|package)/
      .test(`${e?.code} ${e?.message}`)) {
      void inline().then(() => finish(job));
    } else {
      job.error = e?.code === "ERR_WORKER_OUT_OF_MEMORY"
        ? `the replay ran out of memory (${heap} MB for this rerun): give the server more memory, or set ` +
          "DATA_ANALYST_RERUN_HEAP_MB higher, or make the exhibits from smaller inputs (fetch only the columns used)"
        : e?.message || String(e);
      finish(job);
    }
  });
  w.on("exit", () => {
    if (!answered) {
      answered = true;
      job.error = job.stopped ? "the rerun was stopped" : "the rerun stopped before it finished";
      finish(job);
    }
  });
  w.unref(); // a pending rerun never keeps the process alive
}

function start(ws: string, stamp: string): Job {
  let resolve!: () => void;
  const done = new Promise<void>((r) => (resolve = r));
  const job: Job = { ws, stamp, created: Date.now(), started: Date.now(), done, resolve, queued: true };
  QUEUE.push(job);
  pump();
  return job;
}

/** Stop a job: a running worker is terminated, a waiting job leaves the queue; awaiters get an error. */
function stop(job: Job): void {
  if (job.drop) clearTimeout(job.drop);
  if (job.finished !== undefined) return;
  job.stopped = true;
  if (job.worker) void job.worker.terminate();        // its exit handler finishes the job and frees the slot
  else if (job.queued) {
    job.error = "the rerun was stopped";
    finish(job);
  }
}

/** Stop and forget a workspace's rerun job (running, waiting or finished). The hosted server calls it when a session
 * ends, so a closed session holds no worker, no queue place and no kept result. */
export function dropRerunJobs(workspace: string): void {
  const ws = path.resolve(workspace);
  const job = JOBS.get(ws);
  if (!job) return;
  JOBS.delete(ws);
  stop(job);
}

/** The workspace's rerun job, started (or restarted after its files changed) if needed. */
export function startRerun(workspace: string): Job | null {
  if (inlineOnly()) return null;
  const ws = path.resolve(workspace);
  const stamp = workspaceStamp(ws);
  const old = JOBS.get(ws);
  if (old && old.stamp === stamp) return old;
  const job = start(ws, stamp);
  JOBS.set(ws, job);
  if (old) stop(old);
  return job;
}

/** The rerun's result, waiting until `until` (ms since the epoch; default now + rerunWaitMs()). Throws RerunPending
 * when it is still running then, and Error when the rerun itself failed. */
export async function awaitRerun(workspace: string, until = Date.now() + rerunWaitMs()): Promise<RerunResult> {
  if (inlineOnly()) return rerunWorkspace(path.resolve(workspace));
  const job = startRerun(workspace);
  if (!job) return rerunWorkspace(path.resolve(workspace));
  if (job.finished === undefined) {
    progress("replaying the exhibit recipes (the rerun)");
    const left = until - Date.now();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.done, new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, left))))]);
    clearTimeout(timer);
  }
  if (job.finished === undefined) {
    throw new RerunPending(Math.round((Date.now() - (job.queued ? job.created : job.started)) / 1000), !!job.queued);
  }
  if (job.error !== undefined) throw new Error(job.error);
  return job.result!;
}

/** Compatibility CLI for phone/OMP callers and the isolated recovery instance.
 * Live jobs may only be submitted to Steward. This entrypoint has no clock. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { loadConfig, loadOnceJobs, mergeJobLists, expandPath } from "./config.js";
import { Store } from "./store.js";
import { submit } from "./steward.js";
import { runJob } from "./runner.js";
import type { Job, Trigger } from "./types.js";

export function dataDir(): string {
  const override = process.env.PI_CRON_DIR;
  if (override) return expandPath(override);
  return path.join(os.homedir(), ".local", "share", "pi-cron");
}

function ensureDirs(dir: string) {
  for (const sub of ["config", "state", "runs", "prompts"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
}

const jobsFile = (dir: string) => path.join(dir, "config", "jobs.yaml");
const onceJobsFile = (dir: string) => path.join(dir, "config", "jobs.once.yaml");

function logLine(...parts: unknown[]) {
  const line = `[${new Date().toISOString()}] ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}`;
  process.stdout.write(line + "\n");
}

/** Append a remediation ticket (<data-dir>/state/remediation-queue.json) and, when
 *  `defaults.onFailure` names a job, trigger that job promptly (e.g. a sentinel that
 *  fixes what it can and pages only when a human must act). Never throws —
 *  remediation must not break scheduling.
 *  kind: failed (code, counts to auto-pause) | auth-error | dependency-fail (never counts). */
function fileRemediationTicket(jobId: string, trigger: Trigger, fails: number, paused: boolean, runDir: string, note: string, kind: string, onFailure: string | undefined): void {
  const dataDir = path.dirname(path.dirname(runDir));
  try {
    const ticketFile = path.join(dataDir, "state", "remediation-queue.json");
    let tickets: Array<Record<string, unknown>> = [];
    try {
      if (fs.existsSync(ticketFile)) {
        const parsed = JSON.parse(fs.readFileSync(ticketFile, "utf8")) as { tickets?: unknown };
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.tickets)) {
          tickets = parsed.tickets as Array<Record<string, unknown>>;
        }
      }
    } catch {
      tickets = [];
    }
    tickets.push({ jobId, trigger, fails, paused, runDir, note, kind, at: new Date().toISOString(), status: "pending" });
    fs.writeFileSync(ticketFile, JSON.stringify({ tickets: tickets.slice(-50) }, null, 2));
    logLine(`remediation ticket filed ${jobId} kind=${kind} fails=${fails}/3${paused ? " AUTO-PAUSED" : ""}`);
  } catch (e: unknown) {
    logLine(`remediation ticket FAILED for ${jobId}: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (!onFailure || onFailure === jobId) return; // no handler configured, or the handler itself failed
  try {
    const daemonJs = process.argv[1];
    if (daemonJs && fs.existsSync(daemonJs)) {
      const child = spawn(process.execPath, [daemonJs, "--run", onFailure], {
        detached: true,
        stdio: "ignore",
        cwd: dataDir,
      });
      child.unref();
      logLine(`${onFailure} triggered for ${jobId}`);
    }
  } catch (e: unknown) {
    logLine(`${onFailure} trigger FAILED for ${jobId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function main() {
  const dir = dataDir();
  ensureDirs(dir);
  const store = new Store(path.join(dir, "state", "state.db"));
  const running = new Set<string>();
  let piBinCache: string | undefined;

  function piBin(defaultsPiBin?: string): string {
    if (defaultsPiBin) return defaultsPiBin;
    if (piBinCache) return piBinCache;
    try {
      const found = execFileSync("bash", ["-lc", "command -v pi"], { encoding: "utf8" }).trim().split("\n").pop()?.trim();
      piBinCache = found || "pi";
    } catch {
      piBinCache = "pi";
    }
    return piBinCache;
  }

  async function loadJobs(): Promise<Job[]> {
    // Ephemeral one-shots live in config/jobs.once.yaml (live-only, never
    // committed): the harness job tools only read jobs.yaml, so one-shots
    // here never break list_jobs/validate_config. Reloaded every tick.
    const main = loadConfig(jobsFile(dir)).jobs;
    return mergeJobLists(main, loadOnceJobs(onceJobsFile(dir)));
  }

  async function fire(job: Job, trigger: Trigger): Promise<boolean> {
    if (job.overlap !== "parallel" && running.has(job.id)) {
      logLine(`skip overlap ${job.id}`);
      return false;
    }
    running.add(job.id);
    const started = Date.now();
    try {
      const defaults = loadConfig(jobsFile(dir)).defaults;
      const summary = await runJob(job, { dataDir: dir, store, piBin: piBin(defaults.piBin), trigger, defaults });
      const st = store.state(job.id, job.enabled);
      if (summary.success) {
        store.patch(job.id, { fails: 0, lastRunAt: new Date().toISOString(), lastStatus: "success" });
        logLine(`done ${job.id} trigger=${trigger} success ${Date.now() - started}ms ${summary.reportNote} run=${summary.runDir}`);
      } else {
        // Typed failures (T1): auth-error / dependency-fail never increment fails
        // and never auto-pause. Only code `failed` counts toward the breaker.
        const kind = (summary as { failureKind?: string }).failureKind ?? "failed";
        if (kind === "auth-error" || kind === "dependency-fail") {
          store.patch(job.id, { lastRunAt: new Date().toISOString(), lastStatus: kind as "auth-error" });
          logLine(
            `done ${job.id} trigger=${trigger} ${kind.toUpperCase()} fails=${st.fails}/3 (not counted) ${Date.now() - started}ms ${summary.reportNote} run=${summary.runDir}`,
          );
          fileRemediationTicket(job.id, trigger, st.fails, false, summary.runDir, summary.reportNote, kind, defaults.onFailure);
        } else {
          const fails = st.fails + 1;
          const patch: Parameters<Store["patch"]>[1] = { fails, lastRunAt: new Date().toISOString(), lastStatus: "failed" };
          let paused = false;
          if (fails >= 3 && st.enabled) {
            patch.enabled = false;
            paused = true;
          }
          store.patch(job.id, patch);
          logLine(
            `done ${job.id} trigger=${trigger} FAILED fails=${fails}/3${paused ? " AUTO-PAUSED" : ""} ${Date.now() - started}ms ${summary.reportNote} run=${summary.runDir}`,
          );
          fileRemediationTicket(job.id, trigger, fails, paused, summary.runDir, summary.reportNote, "failed", defaults.onFailure);
        }
      }
      return summary.success;
    } catch (e: unknown) {
      logLine(`fire ${job.id} ERROR: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      running.delete(job.id);
    }
  }

  const runIdx = process.argv.indexOf("--run");
  if (runIdx !== -1) {
    const id = process.argv[runIdx + 1];
    if (!id) {
      logLine("usage: daemon.js --run <job-id>");
      process.exit(2);
    }
    let jobs: Job[];
    try {
      jobs = await loadJobs();
    } catch (e: unknown) {
      logLine(`config ERROR: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }
    const job = jobs.find((j) => j.id === id);
    if (!job) {
      logLine(`job not found: ${id}`);
      process.exit(2);
    }
    logLine(`manual run start ${id}`);
    if (!store.managed() && path.resolve(dir) === path.join(os.homedir(), ".local", "share", "pi-cron")) {
      throw new Error("Missing Steward ledger; no local fallback");
    }
    const success = store.managed() ? (await submit(dir,id)).ok : await fire(job, "manual");
    logLine(`manual run end ${id} success=${success}`);
    try {
      store.close();
    } catch {}
    process.exit(success ? 0 : 1);
  }
  // visibility for ephemeral one-shots: harness list_jobs only reads
  // jobs.yaml, so this is how you see what's pending in jobs.once.yaml.
  if (process.argv.includes("--list-once")) {
    let jobs: Job[];
    try {
      jobs = await loadJobs();
    } catch (e: unknown) {
      logLine(`config ERROR: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }
    const once = jobs.filter((j) => j.once === true);
    if (!once.length) {
      logLine("no pending one-shot jobs");
    }
    for (const j of once) {
      const st = store.state(j.id, j.enabled);
      logLine(
        `${st.enabled ? "●" : "⛔"} ${j.id} once ${j.runAt ?? "?"} fails:${st.fails}/3 last:${st.lastRunAt ?? "never"} ${st.lastStatus ?? ""}`
      );
    }
    try {
      store.close();
    } catch {}
    process.exit(0);
  }

  store.close();
  throw new Error("Client only: use --run JOB or --list-once");
}

void main();

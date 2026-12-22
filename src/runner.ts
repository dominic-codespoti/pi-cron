/** Step engine. Shell via child_process only — pi.exec is never used, so runs
 *  cannot die from stale extension contexts. */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CronError } from "./errors.js";
import { renderVars, baseVars } from "./vars.js";
import { expandPath, resolveConfigPath } from "./config.js";
import { buildPrintCommand, defaultPromptsDir, parseSkillFile, sessionArgs } from "./llm.js";
import { applySink } from "./sinks.js";
import { classifyFailure, type FailureKind } from "./failureKind.js";
import type { Defaults, Job, Step, StepResult, Trigger } from "./types.js";
import type { Store } from "./store.js";

// LLM concurrency semaphore =1 (T5): exec steps stay parallel, LLM `pi --print`
// steps queue. Prevents morning-burst 07:15-09:30 parallel LLMs from spiking
// CPU/RAM and causing E_TIMEOUT/429s. In-process only; cross-process still
// single-flighted by the scheduler lock for the same job.
let llmSlot: Promise<void> | null = null;
async function withLlmSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (llmSlot) {
    try {
      await llmSlot;
    } catch {}
  }
  let release!: () => void;
  llmSlot = new Promise<void>((res) => (release = res));
  try {
    return await fn();
  } finally {
    llmSlot = null;
    release();
  }
}

export interface RunCtx {
  dataDir: string;
  store: Store;
  piBin: string;
  /** omp binary override (tests); else defaults.omp.bin or `omp` on PATH */
  ompBin?: string;
  trigger: Trigger;
  defaults: Defaults;
  dryRun?: boolean; // gather plan without executing (validate path)
}

export interface RunSummary {
  jobId: string;
  trigger: Trigger;
  runDir: string;
  success: boolean;
  failureKind: FailureKind;
  steps: StepResult[];
  reportNote: string;
}

/** extract the last {...} balanced object after "usage": on a line (handles nested cost:{}) */
export function extractUsage(line: string): string | undefined {
  const at = line.indexOf('"usage":{');
  if (at < 0) return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  const start = at + 8; // position of opening { ("usage": is 8 chars)
  for (let i = start; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          const u = JSON.parse(line.slice(start, i + 1)) as Record<string, unknown>;
          const num = (v: unknown) => (typeof v === "number" ? v : "?");
          const cost = num((u.cost as any)?.total);
          return `input=${num(u.input)} output=${num(u.output)} reasoning=${num(u.reasoning ?? u.reasoningTokens)}${cost === "?" ? "" : ` $${Number(cost).toFixed(4)}`}`;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** best-effort usage extraction: session JSONL keeps per-turn {usage} records.
 *  Never throws — observability must not break runs. */
export function sessionDirFor(cwd: string): string {
  const slug = cwd.replace(/^\//, "").replace(/\//g, "-");
  return path.join(os.homedir(), ".pi", "agent", "sessions", `--${slug}--`);
}

/** omp: newest session file in a session directory. */
export function lastUsageInDir(dir: string): string | undefined {
  try {
    if (!fs.existsSync(dir)) return undefined;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
    if (!files.length) return undefined;
    const lines = fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const extracted = extractUsage(lines[i]);
      if (extracted) return extracted;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function lastUsage(cwd: string, sessionId: string): string | undefined {
  try {
    const dir = sessionDirFor(cwd);
    if (!fs.existsSync(dir)) return undefined;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(`_${sessionId}.jsonl`));
    if (!files.length) return undefined;
    files.sort();
    const lines = fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const extracted = extractUsage(lines[i]);
      if (extracted) return extracted;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const MAX_OUTPUT = 50 * 1024 * 1024;

function execBash(
  cmd: string[],
  opts: { cwd: string; timeoutMs: number; env?: Record<string, string> },
): Promise<{ stdout: string; stderr: string; code: number | undefined; killed: boolean }> {
  return new Promise((resolve) => {
    // stdio stdin:ignore is load-bearing — `pi --print` blocks forever on an open stdin pipe
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
    });
    let stdout = "";
    let stderr = "";
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, opts.timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + String(e?.message ?? e), code: 1, killed });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? (killed ? 124 : 1), killed });
    });
  });
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

export async function runJob(job: Job, ctx: RunCtx): Promise<RunSummary> {
  const now = new Date();
  const tz = job.timezone ?? ctx.defaults.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const vars: Record<string, string> = {
    ...baseVars(now, tz),
    JOB: job.id,
    RUNDIR: "",
    SCRATCH: "",
    STEP: "",
  };
  const runDir = path.join(ctx.dataDir, "runs", `${job.id}-${stamp()}`);
  const scratch = path.join(runDir, "scratch");
  fs.mkdirSync(scratch, { recursive: true });
  vars.RUNDIR = runDir;
  vars.SCRATCH = scratch;

  const cwd = job.cwd ? expandPath(job.cwd) : ctx.dataDir;
  const promptsDir = job.promptsDir ? resolveConfigPath(job.promptsDir, ctx.dataDir) : defaultPromptsDir(ctx.dataDir, job.id);
  const week = vars.WEEK;
  const runStamp = `${vars.DATE}T${vars.TIME.replace(":", "-")}`;
  const runId = ctx.store.recordRun(job.id, week, ctx.trigger, runDir, (job.overlap ?? ctx.defaults.overlap) !== "parallel");
  try {
    return await runSteps(job, ctx, runId, runDir, scratch, cwd, promptsDir, vars, tz, runStamp);
  } catch (err) {
    ctx.store.interrupt(runId, "runner-exception");
    throw err;
  }
}

async function runSteps(job: Job, ctx: RunCtx, runId: number, runDir: string, scratch: string,
  cwd: string, promptsDir: string, vars: Record<string, string>, tz: string, runStamp: string): Promise<RunSummary> {
  const week = vars.WEEK;

  const transcript: string[] = [];
  const log = (line: string) => transcript.push(`[${new Date().toISOString()}] ${line}`);
  log(`run start trigger=${ctx.trigger} tz=${tz} cwd=${cwd}`);

  // freeze resolved config for reproducibility
  fs.writeFileSync(path.join(runDir, "RUN.yaml"), JSON.stringify({ job, vars, trigger: ctx.trigger }, null, 2));

  const steps: StepResult[] = [];
  let aborted = false;
  let stepIdx = 0;

  for (const step of job.steps) {
    stepIdx += 1;
    const tag = String(stepIdx).padStart(2, "0") + "-" + step.name.replace(/[^a-z0-9-_]+/gi, "-");
    const stepVars = { ...vars, STEP: step.name };
    const timeoutMs = step.timeoutMs ?? job.timeoutMs ?? 300_000;

    // condition gate (after scheduling — cheap gates first by convention).
    // conditions render the same {{vars}} (e.g. {{SCRATCH}}) as prompts.
    if (step.condition && !aborted) {
      ctx.store.progress(runId, `condition:${stepIdx}`, 5000);
      let cond: string;
      try {
        cond = renderVars(step.condition, stepVars);
      } catch (e: any) {
        throw new CronError("E_CONFIG", `step "${step.name}": bad condition template: ${e?.message ?? String(e)}`);
      }
      const gateStart = Date.now();
      const c = await execBash(["bash", "-lc", cond], { cwd, timeoutMs: 5_000 });
      if (c.killed || (c.code !== 0 && c.code !== 1)) {
        const reason = c.killed ? "gate timeout" : `gate error ${c.code}`;
        log(`step ${step.name} FAILED: ${reason}`);
        steps.push({ name: step.name, exitCode: 2, stdout: reason, durationMs: Date.now() - gateStart });
        aborted = step.onFail !== "continue";
        continue;
      }
      if (c.code === 1) {
        log(`step ${step.name}: condition false (exit ${c.code}), skipped`);
        steps.push({ name: step.name, skipped: `condition exit ${c.code}`, stdout: "", durationMs: 0 });
        continue;
      }
    }
    if (aborted) {
      steps.push({ name: step.name, skipped: "previous step aborted", stdout: "", durationMs: 0 });
      continue;
    }

    const start = Date.now();
    try {
      if (step.run.type === "exec") {
        if (ctx.dryRun) {
          steps.push({ name: step.name, skipped: "dry-run", stdout: "", durationMs: 0 });
          continue;
        }
        let cmd: string;
        try {
          cmd = renderVars(step.run.command, stepVars);
        } catch (e: any) {
          throw new CronError("E_CONFIG", `step "${step.name}": bad command template: ${e?.message ?? String(e)}`);
        }
        ctx.store.progress(runId, `exec:${stepIdx}`, timeoutMs);
        const r = await execBash(["bash", "-lc", cmd], { cwd, timeoutMs });
        const dur = Date.now() - start;
        fs.writeFileSync(path.join(runDir, `${tag}.stdout.log`), r.stdout);
        if (r.stderr) fs.writeFileSync(path.join(runDir, `${tag}.stderr.log`), r.stderr);
        log(`step ${step.name}: exit=${r.code} killed=${r.killed} ${dur}ms`);
        if (r.killed) throw new CronError("E_TIMEOUT", `step "${step.name}" exceeded ${timeoutMs}ms`);
        if (r.code !== 0) throw new CronError("E_STEP", `step "${step.name}" exited ${r.code}: ${r.stderr.slice(0, 500)}`);
        steps.push({ name: step.name, exitCode: r.code ?? 0, stdout: r.stdout, durationMs: dur });
      } else {
        // llm step: render prompt file -> pi --print @rendered
        const srcPrompt = path.isAbsolute(step.run.prompt) ? step.run.prompt : path.join(promptsDir, step.run.prompt);
        if (!fs.existsSync(srcPrompt)) {
          throw new CronError("E_CONFIG", `step "${step.name}": prompt file not found: ${srcPrompt}`, {
            next: `create ${srcPrompt} or fix promptsDir`,
          });
        }
        const rendered = renderVars(fs.readFileSync(srcPrompt, "utf8"), stepVars);
        const renderedPath = path.join(runDir, `${tag}.prompt.rendered.md`);
        fs.writeFileSync(renderedPath, rendered);
        const sess = sessionArgs(step.run.session, job.id, week, runStamp);
        const runtime = step.run.runtime ?? job.runtime ?? ctx.defaults.runtime ?? "pi";
        const skillPaths = (step.run.skills ?? []).map(expandPath);
        const omp = ctx.defaults.omp ?? {};
        const built = buildPrintCommand(step.run, {
          runtime,
          sessionRoot: path.join(ctx.dataDir, "sessions", "omp"),
          profile: omp.profile,
          extensionMap: omp.extensionMap ? Object.fromEntries(Object.entries(omp.extensionMap).map(([k, v]) => [expandPath(k), expandPath(v)])) : undefined,
          skillEntries: runtime === "omp" ? skillPaths.map((p) => parseSkillFile(p, fs.readFileSync(p, "utf8"))) : undefined,
          piBin: runtime === "omp" ? (ctx.ompBin ?? (omp.bin ? expandPath(omp.bin) : "omp")) : ctx.piBin,
          promptFile: renderedPath,
          cwd,
          sessionId: sess.sessionId,
          noSession: sess.noSession,
          model: step.run.model ?? job.model,
          thinking: step.run.thinking ?? job.thinking,
          tools: step.run.tools,
          skills: skillPaths,
          extensions: (step.run.extensions ?? job.extensions)?.map(expandPath),
          approve: step.run.approve,
          contextFiles: step.run.contextFiles,
        });
        // The skills block is long; log its size instead.
        const shown = `${built.cmd} ${built.args.map((a, i) => (built.args[i - 1] === "--append-system-prompt" ? `<${a.length} chars>` : a)).join(" ")}`;
        if (ctx.dryRun) {
          // The plan shows the command each step would run (runtime dialect included).
          steps.push({ name: step.name, skipped: "dry-run", stdout: shown, durationMs: 0, renderedPromptPath: renderedPath });
          continue;
        }
        log(`step ${step.name}: ${shown}`);
        // Serialize LLM steps across concurrent jobs (T5). Exec steps bypass.
        // PI_CRON_* lets per-job extensions (cron-guard) pick the step's policy.
        const env = { ...built.env, PI_CRON_JOB: job.id, PI_CRON_STEP: step.name, PI_CRON_SCRATCH: scratch, PI_CRON_DIR: ctx.dataDir };
        ctx.store.progress(runId, `queue:${stepIdx}`, 1800000);
        const r = await withLlmSlot(() => {
          ctx.store.progress(runId, `llm:${stepIdx}`, timeoutMs);
          return execBash([built.cmd, ...built.args], { cwd: built.cwd, timeoutMs, env });
        });
        const dur = Date.now() - start;
        fs.writeFileSync(path.join(runDir, `${tag}.stdout.log`), r.stdout);
        if (r.stderr) fs.writeFileSync(path.join(runDir, `${tag}.stderr.log`), r.stderr);
        log(`step ${step.name}: exit=${r.code} killed=${r.killed} ${dur}ms`);
        if (r.killed) throw new CronError("E_TIMEOUT", `step "${step.name}" exceeded ${timeoutMs}ms`);
        if (r.code !== 0) throw new CronError("E_LLM", `step "${step.name}" ${runtime} exited ${r.code}: ${r.stderr.slice(0, 500)}`);
        if (sess.sessionId) {
          const usage = runtime === "omp" ? lastUsageInDir(path.join(ctx.dataDir, "sessions", "omp", sess.sessionId)) : lastUsage(built.cwd, sess.sessionId);
          if (usage) log(`step ${step.name}: usage ${usage}`);
        }
        steps.push({ name: step.name, exitCode: r.code ?? 0, stdout: r.stdout, durationMs: dur, renderedPromptPath: renderedPath });
      }
    } catch (e: any) {
      const dur = Date.now() - start;
      const msg = e instanceof CronError ? e.format() : String(e?.message ?? e);
      log(`step ${step.name} FAILED: ${msg}`);
      steps.push({ name: step.name, exitCode: 1, stdout: msg, durationMs: dur });
      if ((step.onFail ?? "abort") === "abort") aborted = true;
      else log(`step ${step.name}: onFail=continue, proceeding`);
    }
  }

  ctx.store.progress(runId, "finalising", 60000);
  const outcomes = steps.map(({ name, exitCode, skipped, durationMs }) => ({ name, exitCode, skipped, durationMs }));
  fs.writeFileSync(path.join(runDir, "steps.json"), JSON.stringify(outcomes), { mode: 0o600 });
  const success = steps.every((s) => s.skipped !== undefined || s.exitCode === 0);
  // report from transcript tail (last step outputs, capped)
  const tail = steps
    .filter((s) => !s.skipped)
    .map((s) => `## ${s.name}\n\n${s.stdout.slice(-3000)}`)
    .join("\n\n");
  let reportNote = "report: none";
  try {
    reportNote = applySink(job.report, tail || "(no step output)", { jobId: job.id, vars });
  } catch (e: any) {
    reportNote = `report FAILED: ${e?.message ?? String(e)}`;
    log(reportNote);
  }
  fs.writeFileSync(path.join(runDir, "transcript.jsonl"), transcript.join("\n") + "\n");
  const failureText = transcript.join("\n") + "\n" + tail;
  const failureKind: FailureKind = success ? "success" : classifyFailure(failureText);
  ctx.store.finishRun(runId, failureKind as "success" | "failed");
  log(`run end success=${success} kind=${failureKind}; ${reportNote}`);
  fs.appendFileSync(path.join(runDir, "transcript.jsonl"), transcript.slice(-3).join("\n") + "\n");
  return { jobId: job.id, trigger: ctx.trigger, runDir, success, failureKind, steps, reportNote };
}

/** pi --print command builder. Pure function — golden-tested, no side effects. */
import * as path from "node:path";
import type { LlmRun, Runtime } from "./types.js";

export interface LlmCtx {
  piBin: string;
  promptFile: string; // already-rendered absolute path
  cwd: string;
  sessionId?: string; // omit + noSession => --no-session
  noSession?: boolean;
  model?: string;
  thinking?: LlmRun["thinking"];
  tools?: string[];
  skills?: string[];
  /** lean mode: only these extensions load (no discovered extensions/skills/templates) */
  extensions?: string[];
  approve?: boolean;
  /** false => --no-context-files */
  contextFiles?: boolean;
  /** CLI dialect; default "pi" */
  runtime?: Runtime;
  /** omp: session root (sessions live in <sessionRoot>/<sessionId>) */
  sessionRoot?: string;
  /** omp: --profile (isolated settings/auth/MCP for unattended runs) */
  profile?: string;
  /** omp: skills, already read (omp has no --skill; they are listed in the system prompt) */
  skillEntries?: SkillEntry[];
  /** omp: replace extension paths (e.g. a Pi-only extension with its omp build) */
  extensionMap?: Record<string, string>;
}

export interface SkillEntry {
  name: string;
  description: string;
  location: string;
}

export interface BuiltCommand {
  cmd: string;
  args: string[];
  cwd: string;
  /** extra environment for the child (omp: PI_CRON_TOOLS, enforced by cron-guard) */
  env?: Record<string, string>;
}

/** resolve session scope to --session-id / --no-session args */
export function sessionArgs(scope: string | undefined, jobId: string, week: string, runStamp: string): { sessionId?: string; noSession?: boolean } {
  const s = scope ?? "week";
  if (s === "none") return { noSession: true };
  if (s === "run") return { sessionId: `${jobId}-${runStamp}` };
  if (s === "week") return { sessionId: `${jobId}-${week}` };
  return { sessionId: s }; // explicit id passthrough
}

export function buildPrintCommand(step: LlmRun, ctx: LlmCtx): BuiltCommand {
  if (ctx.runtime === "omp") return buildOmpCommand(ctx);
  const args = ["--print"];
  if (ctx.noSession) args.push("--no-session");
  else if (ctx.sessionId) args.push("--session-id", ctx.sessionId);
  if (ctx.model) args.push("--model", ctx.model);
  if (ctx.thinking) args.push("--thinking", ctx.thinking);
  if (ctx.tools && ctx.tools.length) args.push("-t", ctx.tools.join(","));
  for (const s of ctx.skills ?? []) args.push("--skill", s);
  if (ctx.extensions) {
    args.push("--no-extensions", "--no-skills", "--no-prompt-templates");
    for (const e of ctx.extensions) args.push("-e", e);
  }
  if (ctx.contextFiles === false) args.push("--no-context-files");
  if (ctx.approve !== false) args.push("--approve");
  args.push("@" + ctx.promptFile);
  return { cmd: ctx.piBin, args, cwd: ctx.cwd };
}

/** Pi tool names → omp: omp's read lists directories and glob finds files. */
const OMP_TOOL_NAMES: Record<string, string> = { ls: "read", find: "glob" };

export function ompTools(tools: string[]): string[] {
  return [...new Set(tools.map((t) => OMP_TOOL_NAMES[t] ?? t))];
}

/** The skills block Pi's --skill would have put in the system prompt. */
export function skillsPrompt(skills: SkillEntry[]): string {
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return [
    "The following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
    ...skills.flatMap((s) => [
      "  <skill>",
      `    <name>${esc(s.name)}</name>`,
      `    <description>${esc(s.description)}</description>`,
      `    <location>${esc(s.location)}</location>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}

/**
 * omp print command. Differences from pi: sessions are directories (`--session-dir` + `--continue`
 * stands in for `--session-id`), skills go into the system prompt, `--approval-mode yolo` replaces
 * `--approve`, and the tool list also travels as PI_CRON_TOOLS because omp adds extension and MCP
 * tools whatever `--tools` says (cron-guard enforces it).
 */
export function buildOmpCommand(ctx: LlmCtx): BuiltCommand {
  const args = ["-p", "--no-title", "--allow-home"];
  if (ctx.profile) args.push("--profile", ctx.profile);
  if (ctx.noSession) args.push("--no-session");
  else if (ctx.sessionId) {
    if (!ctx.sessionRoot) throw new Error("omp sessions need sessionRoot");
    args.push("--session-dir", path.join(ctx.sessionRoot, ctx.sessionId), "--continue");
  }
  if (ctx.model) args.push("--model", ctx.model);
  if (ctx.thinking) args.push("--thinking", ctx.thinking);
  const tools = ctx.tools?.length ? ompTools(ctx.tools) : undefined;
  if (tools) args.push("--tools", tools.join(","));
  if (ctx.skillEntries?.length) args.push("--append-system-prompt", skillsPrompt(ctx.skillEntries));
  if (ctx.extensions) {
    args.push("--no-extensions", "--no-skills", "--no-rules");
    for (const e of ctx.extensions) args.push("-e", ctx.extensionMap?.[e] ?? e);
  }
  if (ctx.contextFiles === false) args.push("--no-context-files");
  if (ctx.approve !== false) args.push("--approval-mode", "yolo");
  args.push("@" + ctx.promptFile);
  const built: BuiltCommand = { cmd: ctx.piBin, args, cwd: ctx.cwd };
  if (tools) built.env = { PI_CRON_TOOLS: tools.join(",") };
  return built;
}

/** Read a SKILL.md's name and description from its frontmatter (falls back to the directory name). */
export function parseSkillFile(location: string, text: string): SkillEntry {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const field = (k: string) => {
    const m = new RegExp(`^${k}:[ \\t]*(.*)$`, "m").exec(fm);
    if (!m) return undefined;
    let v = m[1].trim();
    if (v === "|" || v === ">" || v === "|-" || v === ">-") {
      // block scalar: following indented lines
      const rest = fm.slice(fm.indexOf(m[0]) + m[0].length).split(/\r?\n/).slice(1);
      const lines: string[] = [];
      for (const l of rest) {
        if (/^\s+\S/.test(l) || l.trim() === "") lines.push(l.trim());
        else break;
      }
      v = lines.join(" ").trim();
    }
    return v.replace(/^(["'])(.*)\1$/, "$2");
  };
  return { name: field("name") ?? path.basename(path.dirname(location)), description: field("description") ?? "", location };
}

/** default prompts dir for a job: <dataDir>/prompts/<jobId> */
export function defaultPromptsDir(dataDir: string, jobId: string): string {
  return path.join(dataDir, "prompts", jobId);
}

import { describe, it, expect } from "vitest";
import { buildPrintCommand, sessionArgs } from "../src/llm.js";

describe("sessionArgs", () => {
  it("defaults to week scope", () => {
    expect(sessionArgs(undefined, "brief", "2026-W36", "x")).toEqual({ sessionId: "brief-2026-W36" });
  });
  it("run / none / custom", () => {
    expect(sessionArgs("run", "brief", "2026-W36", "2026-09-04T06-45")).toEqual({ sessionId: "brief-2026-09-04T06-45" });
    expect(sessionArgs("none", "brief", "2026-W36", "x")).toEqual({ noSession: true });
    expect(sessionArgs("project-thread", "brief", "2026-W36", "x")).toEqual({ sessionId: "project-thread" });
  });
});

describe("buildPrintCommand", () => {
  it("builds golden argv for a week-scoped triage step", () => {
    const b = buildPrintCommand(
      { type: "llm", prompt: "triage.md", thinking: "high", tools: ["read", "bash"], skills: ["/s/notes-skill"] },
      {
        piBin: "/home/user/.local/bin/pi",
        promptFile: "/tmp/r/01-triage.prompt.rendered.md",
        cwd: "/home/user/notes",
        sessionId: "brief-2026-W36",
        model: "provider/model",
        thinking: "high",
        tools: ["read", "bash"],
        skills: ["/s/notes-skill"],
        approve: true,
      },
    );
    expect(b).toEqual({
      cmd: "/home/user/.local/bin/pi",
      cwd: "/home/user/notes",
      args: [
        "--print",
        "--session-id",
        "brief-2026-W36",
        "--model",
        "provider/model",
        "--thinking",
        "high",
        "-t",
        "read,bash",
        "--skill",
        "/s/notes-skill",
        "--approve",
        "@/tmp/r/01-triage.prompt.rendered.md",
      ],
    });
  });
  it("one-shot uses --no-session and skips optionals", () => {
    const b = buildPrintCommand(
      { type: "llm", prompt: "p.md" },
      { piBin: "pi", promptFile: "/tmp/p.md", cwd: "/tmp", noSession: true },
    );
    expect(b.args).toEqual(["--print", "--no-session", "--approve", "@/tmp/p.md"]);
  });
  it("contextFiles: false drops AGENTS.md/CLAUDE.md", () => {
    const b = buildPrintCommand(
      { type: "llm", prompt: "p.md", contextFiles: false },
      { piBin: "pi", promptFile: "/tmp/p.md", cwd: "/tmp", noSession: true, extensions: ["/e/guard.ts"], contextFiles: false },
    );
    expect(b.args).toEqual(["--print", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "-e", "/e/guard.ts", "--no-context-files", "--approve", "@/tmp/p.md"]);
  });
  it("lean mode disables discovery and loads only listed extensions; explicit skills still pass", () => {
    const b = buildPrintCommand(
      { type: "llm", prompt: "p.md" },
      {
        piBin: "pi",
        promptFile: "/tmp/p.md",
        cwd: "/tmp",
        noSession: true,
        tools: ["read", "write"],
        skills: ["/s/profile/SKILL.md"],
        extensions: ["/x/memory-bootstrap.ts", "/x/cron-guard.ts"],
      },
    );
    expect(b.args).toEqual([
      "--print", "--no-session", "-t", "read,write", "--skill", "/s/profile/SKILL.md",
      "--no-extensions", "--no-skills", "--no-prompt-templates",
      "-e", "/x/memory-bootstrap.ts", "-e", "/x/cron-guard.ts",
      "--approve", "@/tmp/p.md",
    ]);
  });
});

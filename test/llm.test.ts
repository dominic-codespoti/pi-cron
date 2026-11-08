import { describe, it, expect } from "vitest";
import { buildPrintCommand, parseSkillFile, sessionArgs } from "../src/llm.js";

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

describe("buildPrintCommand (omp)", () => {
  const base = {
    piBin: "/usr/bin/omp",
    promptFile: "/tmp/r/01-triage.prompt.rendered.md",
    cwd: "/home/user/notes",
    runtime: "omp" as const,
    sessionRoot: "/data/sessions/omp",
  };
  it("golden argv for a week-scoped lean step", () => {
    const b = buildPrintCommand(
      { type: "llm", prompt: "triage.md" },
      {
        ...base,
        profile: "cron",
        sessionId: "brief-2026-W36",
        model: "provider/model",
        thinking: "high",
        tools: ["read", "ls", "find", "bash", "web_search"],
        skillEntries: [{ name: "notes", description: "Vault <notes> & memory", location: "/s/notes/SKILL.md" }],
        extensions: ["/x/memory.ts", "/x/search-hub.ts"],
        extensionMap: { "/x/search-hub.ts": "/omp/search-hub.js" },
        contextFiles: false,
      },
    );
    expect(b.cmd).toBe("/usr/bin/omp");
    expect(b.cwd).toBe("/home/user/notes");
    expect(b.env).toEqual({ PI_CRON_TOOLS: "read,glob,bash,web_search" });
    const sp = b.args[b.args.indexOf("--append-system-prompt") + 1];
    expect(sp).toContain("<name>notes</name>");
    expect(sp).toContain("<description>Vault &lt;notes&gt; &amp; memory</description>");
    expect(sp).toContain("<location>/s/notes/SKILL.md</location>");
    expect(b.args.map((a) => (a === sp ? "<skills>" : a))).toEqual([
      "-p", "--no-title", "--allow-home",
      "--profile", "cron",
      "--session-dir", "/data/sessions/omp/brief-2026-W36", "--continue",
      "--model", "provider/model",
      "--thinking", "high",
      "--tools", "read,glob,bash,web_search",
      "--append-system-prompt", "<skills>",
      "--no-extensions", "--no-skills", "--no-rules",
      "-e", "/x/memory.ts",
      "-e", "/omp/search-hub.js",
      "--no-context-files",
      "--approval-mode", "yolo",
      "@/tmp/r/01-triage.prompt.rendered.md",
    ]);
  });
  it("no session, no tools, approve false", () => {
    const b = buildPrintCommand({ type: "llm", prompt: "x.md" }, { ...base, noSession: true, approve: false });
    expect(b.args).toEqual(["-p", "--no-title", "--allow-home", "--no-session", "@/tmp/r/01-triage.prompt.rendered.md"]);
    expect(b.env).toBeUndefined();
  });
  it("pi stays the default dialect", () => {
    const b = buildPrintCommand({ type: "llm", prompt: "x.md" }, { ...base, runtime: undefined, sessionId: "s" });
    expect(b.args.slice(0, 3)).toEqual(["--print", "--session-id", "s"]);
  });
});

describe("parseSkillFile", () => {
  it("reads name and description (plain, quoted, block scalar)", () => {
    expect(parseSkillFile("/s/a/SKILL.md", "---\nname: tax-decide\ndescription: \"Classify receipts\"\n---\nbody")).toEqual({
      name: "tax-decide", description: "Classify receipts", location: "/s/a/SKILL.md",
    });
    expect(parseSkillFile("/s/deep/SKILL.md", "---\nname: deep\ndescription: |\n  Line one\n  line two.\nlicense: x\n---\n").description).toBe("Line one line two.");
    expect(parseSkillFile("/s/Profile/SKILL.md", "no frontmatter").name).toBe("Profile");
  });
});

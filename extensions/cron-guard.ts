/**
 * cron-guard.ts — deterministic tool-call policy for unattended pi-cron LLM steps.
 *
 * Load it only from pi-cron (`defaults.extensions` / `-e`, lean mode) — keep it out
 * of ~/.pi/agent/extensions so interactive sessions never load it. Unattended
 * steps often read untrusted text (email, feeds, CI logs), so this blocks, before
 * the tool runs and with no model judgement involved:
 *   1. any read/list/search/write/edit/bash that touches a secret path;
 *   2. writes outside the step's write roots (run scratch + /tmp/pi-cron + policy roots);
 *      a `confine`d step writes only to its scratch + step roots and reads only there
 *      + `readRoots` (steps that handle untrusted content next to an outbound tool);
 *   3. writes to protected paths (pi config, pi-cron data/config, this checkout, shell rc);
 *   4. bash, per step: "deny" (default) | { allow: [binaries] } (one simple command,
 *      no shell metacharacters, every operand inside the write roots) | "open"
 *      (secret paths and raw network tools still blocked).
 * Policy: <data-dir>/config/cron-guard.json (data dir from PI_CRON_DIR, default
 * ~/.local/share/pi-cron):
 *   { "defaults": { "writeRoots": [], "secretPaths": [], "protectedPaths": [] },
 *     "steps": { "<job>/<step>": { "bash": ..., "writeRoots": [], "confine": true, "readRoots": [] },
 *                "<job>": { ... } } }
 * pi-cron sets PI_CRON_JOB / PI_CRON_STEP / PI_CRON_SCRATCH / PI_CRON_DIR for each
 * llm step. Missing policy ⇒ strictest behaviour. Every block is logged to
 * <data-dir>/state/cron-guard.log.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const HOME = os.homedir();
const CHECKOUT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

type BashPolicy = "deny" | "open" | { allow: string[] };
interface StepPolicy {
  bash?: BashPolicy;
  /** extra write roots (absolute or ~/...) on top of the defaults */
  writeRoots?: string[];
  /**
   * Confine the step to its run: writes only to the run scratch and this step's `writeRoots`
   * (no `defaults.writeRoots`, no shared /tmp/pi-cron), and read/grep/find/ls only there plus
   * `readRoots`. For steps that see untrusted content (web pages, mail) and must not reach
   * private data they could leak through an outbound tool.
   */
  confine?: boolean;
  /** Restrict the implicit confined scratch root to one named child directory. */
  scratchSubdir?: string;
  /** with `confine`: extra read-only roots (files or directories) */
  readRoots?: string[];
  /** with `confine`: tools allowed besides the file/web defaults (CONFINED_TOOLS); all others are denied */
  allowTools?: string[];
}

/** A confined step may call only these (plus `allowTools`); MCP, codemode, tool_search, Agent etc. are denied. */
const CONFINED_TOOLS = ["read", "write", "edit", "grep", "find", "ls", "glob", "ast_grep", "bash", "web_search"];
/** Read/search tools whose `path` is checked for secrets and confinement (Pi + omp names). */
const READ_TOOLS = new Set(["read", "grep", "find", "ls", "glob", "ast_grep"]);
interface PolicyFile {
  defaults?: { writeRoots?: string[]; secretPaths?: string[]; protectedPaths?: string[]; denyPaths?: string[] };
  steps?: Record<string, StepPolicy>;
}

// Common credential locations; instances add their own via defaults.secretPaths.
const BUILTIN_SECRETS = [
  "~/.pi/agent/auth.json",
  "~/.pi/agent/secrets.json",
  "~/.pi/agent/models-store.json",
  "~/.omp/agent/agent.db",
  "~/.omp/agent/secrets.json",
  "~/.omp/profiles",
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.azure",
  "~/.config/gcloud",
  "~/.config/gh",
  "~/.docker/config.json",
  "~/.kube",
  "~/.netrc",
  "~/.git-credentials",
  "~/.npmrc",
  "~/.cloudflared",
  "~/.wrangler",
  "~/.config/.wrangler",
];
const SECRET_NAME = /(^|\/)\.env(\.[\w-]+)?$|\.(pem|key|p12|pfx)$/i;

// Writing here would let injected text persist (extensions, jobs, skills, units, shell init).
const BUILTIN_PROTECTED = ["~/.pi", "~/.omp", "~/.config", "~/.local/bin", "~/.bashrc", "~/.zshrc", "~/.profile", "~/.bash_profile"];

const NETWORK_BINARIES = new Set(["curl", "wget", "nc", "ncat", "netcat", "socat", "ssh", "scp", "sftp", "rsync", "telnet", "ftp"]);
// Allowlist mode: one simple command — no chaining, substitution, redirection, globbing or escapes.
const SHELL_META = /[;&|`$<>(){}\n\\*?]/;

/** Split a simple command into words honouring '...' and "..." (no escapes — `\` is rejected upstream). */
function words(command: string): string[] | undefined {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let started = false;
  for (const ch of command.trim()) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = "";
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started || cur) out.push(cur);
  return out;
}

/** `scheme://…` (URL or an omp internal URI like xd://, agent://, local://). */
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;

/**
 * Why a URL read must be refused, or undefined when it may go ahead. omp's `read` fetches http(s) URLs
 * (and bare `www.` hosts), so this is the only fetch path a confined step has. Literal hosts only: DNS
 * answers and redirects are not inspected, so a public name that resolves or redirects into the LAN gets through.
 */
export function blockedUrl(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(/^www\./i.test(raw) ? `https://${raw}` : raw);
  } catch {
    return "unparseable URL";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "not an http(s) URL";
  if (u.username || u.password) return "URL carries credentials";
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return "empty host";
  const priv = "private or local host";
  if (host.includes(":")) {
    // WHATWG serialises ::ffff:127.0.0.1 as ::ffff:7f00:1; unwrap it and test the IPv4 inside.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      return privateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]) ? priv : undefined;
    }
    return host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith("64:ff9b:") || host.startsWith("2002:") ? priv : undefined;
  }
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) return privateV4(v4.slice(1).map(Number)) ? priv : undefined;
  // Single-label names (`pi`, `homeassistant`) and LAN suffixes resolve inside the network.
  if (!host.includes(".") || /\.(localhost|local|internal|lan|home\.arpa|ts\.net)$/.test(host)) return priv;
  return undefined;
}

/** Loopback, RFC1918, link-local, CGNAT (tailnet), benchmarking, "this network" and multicast/reserved ranges. */
function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/**
 * Every way a path argument may be read: omp accepts `file:sel` selectors (`notes.md:10-20`) and,
 * for search tools, several paths in one string split on `,` `;` or whitespace (outside braces).
 * The guard checks all readings: the literal string, the selector-stripped one, and each part.
 */
export function pathReadings(raw: string): { literal: string[]; parts: string[] } {
  const strip = (p: string) => p.replace(/:[^/:]*$/, "");
  // omp drops a leading `:` before a path (`:~/x`, `:/etc/x`, `:../x`).
  const decolon = (p: string) => (/^:(?=[/\\~]|\.\.?[/\\])/.test(p) ? p.slice(1) : p);
  raw = decolon(raw);
  const literal = [...new Set([raw, strip(raw)].filter(Boolean))];
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of raw) {
    if (ch === "{") depth++;
    if (ch === "}" && depth > 0) depth--;
    if (depth === 0 && /[,;\s]/.test(ch)) {
      if (cur) parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) parts.push(cur);
  const split = parts.length > 1 ? [...new Set(parts.map(decolon).flatMap((p) => [p, strip(p)]))] : [];
  return { literal, parts: split };
}

/** Directory a glob pattern can reach: everything before the first glob character. */
function globBase(p: string): string {
  const i = p.search(/[*?[{]/);
  if (i < 0) return p;
  const head = p.slice(0, i);
  return head.includes("/") ? head.slice(0, head.lastIndexOf("/") + 1) || "/" : ".";
}

function expand(p: string, cwd: string): string {
  const e = p.startsWith("~/") ? path.join(HOME, p.slice(2)) : p === "~" ? HOME : p;
  return path.resolve(cwd, e);
}

/** Resolve symlinks for the deepest existing ancestor so links can't escape a root. */
function real(p: string): string {
  let cur = p;
  const rest: string[] = [];
  while (cur !== path.dirname(cur)) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      rest.push(path.basename(cur));
      cur = path.dirname(cur);
    }
  }
  return p;
}

const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

function loadPolicy(dataDir: string): PolicyFile {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "config", "cron-guard.json"), "utf8")) as PolicyFile;
  } catch {
    return {};
  }
}

// The worker pre-creates one private counter file per activity. No prompt, tool
// arguments, responses, paths or credential IDs enter the usage record. Works
// for --no-session too. Telemetry failures must never change the tool policy.
function meter(pi: ExtensionAPI, dataDir: string) {
  const target = process.env.STEWARD_METER;
  if (!target || !/^\.counter-[a-z0-9_]+\.jsonl$/.test(path.basename(target))) return;
  const folder = path.dirname(target);
  if (path.dirname(folder) !== path.resolve(dataDir, "runs") || path.resolve(target) !== target) return;
  const emit = (row: object) => {
    try {
      if (fs.realpathSync(folder) !== folder) return;
      const c = fs.constants;
      const fd = fs.openSync(target, c.O_APPEND | c.O_WRONLY | c.O_NOFOLLOW | c.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (st.isFile() && st.nlink === 1 && !(st.mode & 0o077) && st.uid === process.getuid?.() && st.size < 1048576) {
          fs.writeSync(fd, JSON.stringify(row) + "\n");
        }
      } finally { fs.closeSync(fd); }
    } catch { /* best effort */ }
  };
  const numeric = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null;
  pi.on("agent_start", () => { emit({event:"start"}); });
  pi.on("message_end", event => {
    const message = event.message;
    if (message.role !== "assistant") return;
    const u = message.usage;
    emit({
      event:"message", model:typeof message.model === "string" && /^[a-zA-Z0-9._:/-]{1,100}$/.test(message.model) ? message.model : null,
      input:numeric(u?.input), output:numeric(u?.output), cacheRead:numeric(u?.cacheRead), cacheWrite:numeric(u?.cacheWrite),
      reasoningTokens:numeric((u as {reasoningTokens?: number} | undefined)?.reasoningTokens), cost:numeric(u?.cost?.total),
      tools:Array.isArray(message.content) ? message.content.filter(c => c?.type === "toolCall").length : null,
    });
  });
  pi.on("agent_end", () => { emit({event:"end"}); });
}

export default function (pi: ExtensionAPI) {
  const job = process.env.PI_CRON_JOB ?? "unknown";
  const step = process.env.PI_CRON_STEP ?? "unknown";
  const scratch = process.env.PI_CRON_SCRATCH;
  const dataDir = expand(process.env.PI_CRON_DIR ?? "~/.local/share/pi-cron", HOME);
  try { meter(pi, dataDir); } catch { /* guard must still install */ }
  const LOG = path.join(dataDir, "state", "cron-guard.log");
  const file = loadPolicy(dataDir);
  const policy = file.steps?.[`${job}/${step}`] ?? file.steps?.[job] ?? {};
  const bashPolicy: BashPolicy = policy.bash ?? "deny";
  const abs = (list: string[] | undefined) => (list ?? []).map((p) => expand(p, HOME));
  const SECRET_PATHS = [...abs(BUILTIN_SECRETS), ...abs(file.defaults?.secretPaths)];
  const DENY_PATHS = file.defaults?.denyPaths ?? [];
  const NEVER_WRITE = [
    ...abs(BUILTIN_PROTECTED),
    ...["config", "state", "scripts", "prompts"].map((d) => path.join(dataDir, d)),
    CHECKOUT,
    ...abs(file.defaults?.protectedPaths),
  ];
  const isSecret = (p: string) => SECRET_NAME.test(p) || SECRET_PATHS.some((s) => within(p, s) || within(s, p));
  const confined = policy.confine === true;
  let scratchRoots = scratch ? [real(scratch)] : [];
  if (confined && policy.scratchSubdir !== undefined) {
    const name = policy.scratchSubdir;
    // Never grant the parent or a symlink target when a narrower root was requested.
    const child = scratch && typeof name === "string" && /^[\w-]+$/.test(name)
      ? path.join(real(scratch), name) : undefined;
    scratchRoots = child && real(child) === child ? [child] : [];
  }
  const writeRoots = (
    confined
      ? [...scratchRoots, ...abs(policy.writeRoots)]
      : ["/tmp/pi-cron", ...scratchRoots, ...abs(file.defaults?.writeRoots), ...abs(policy.writeRoots)]
  ).map(real);
  const readRoots = [...writeRoots, ...abs(policy.readRoots).map(real)];
  const toolAllow = process.env.PI_CRON_TOOLS ? new Set(process.env.PI_CRON_TOOLS.split(",").map((t) => t.trim()).filter(Boolean)) : undefined;

  const deny = (tool: string, reason: string) => {
    try {
      fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${job}/${step} BLOCKED ${tool}: ${reason}\n`);
    } catch {
      /* log dir missing — still block */
    }
    return { block: true, reason: `cron-guard: ${reason}` };
  };

  const checkWrite = (tool: string, p: string) => {
    if (isSecret(p)) return deny(tool, `secret path ${p}`);
    if (NEVER_WRITE.some((n) => within(p, n))) return deny(tool, `protected path ${p}`);
    if (!writeRoots.some((r) => within(p, r))) return deny(tool, `write outside allowed roots: ${p}`);
    return undefined;
  };

  const deniedPath = (value: string, cwd: string) => {
    const candidate = real(expand(value, cwd));
    return DENY_PATHS.some((prefix) => within(candidate, real(expand(prefix, cwd))));
  };

  /** read/search family: secrets (any reading), secret-containing scopes, confinement. */
  const checkRead = (tool: string, raw: string, cwd: string) => {
    // omp's read fetches http(s) URLs and bare `www.` hosts: a confined step's only way to read a page.
    const scheme = SCHEME.exec(raw)?.[1]?.toLowerCase() ?? (tool === "read" && /^www\./i.test(raw) ? "http" : undefined);
    if (scheme) {
      if (tool !== "read") return deny(tool, `URI paths are not searchable: ${raw}`);
      if (scheme === "http" || scheme === "https") {
        if (!confined) return deny(tool, `URL reads are allowed only in confined steps: ${raw}`);
        const why = blockedUrl(raw);
        return why ? deny(tool, `${why}: ${raw}`) : undefined;
      }
      if (scheme === "file") return checkRead(tool, raw.replace(/^file:\/\//i, ""), cwd);
      // xd:// is tool documentation; other internal URIs (agent://, local://…) are not files.
      if (scheme === "xd") return undefined;
      return confined ? deny(tool, `internal URI not allowed in a confined step: ${raw}`) : undefined;
    }
    const { literal, parts } = pathReadings(raw);
    for (const r of [...literal, ...parts]) {
      if (deniedPath(r, cwd)) return deny(tool, `denied path ${r}`);
      const p = real(expand(r, cwd));
      if (isSecret(p)) return deny(tool, `secret path ${p}`);
      // Searching a directory that contains secrets (e.g. ~ or ~/.config) is also refused.
      if (tool !== "read" && SECRET_PATHS.some((s) => within(s, p))) return deny(tool, `search scope contains secrets: ${p}`);
    }
    if (confined) {
      const inside = (r: string) => readRoots.some((root) => within(real(expand(r, cwd)), root));
      if (!literal.some(inside) && !(parts.length && parts.every(inside))) return deny(tool, `read outside confined roots: ${raw}`);
    }
    return undefined;
  };

  const check = (tool: string, input: Record<string, unknown>, nested: boolean): ReturnType<typeof deny> | undefined => {
    const cwd = process.cwd();
    if (confined && !CONFINED_TOOLS.includes(tool) && !(policy.allowTools ?? []).includes(tool)) {
      return deny(tool, `tool not allowed in a confined step: ${tool}`);
    }
    // The step's own tool list (PI_CRON_TOOLS, set by the runner). omp adds extension and MCP
    // tools to a session whatever --tools says, so the list is enforced here.
    if (toolAllow && !toolAllow.has(tool)) return deny(tool, `tool not in this step's tools: ${tool}`);

    for (const key of ["path", "file_path", "paths"]) {
      const value = input[key];
      const candidates = typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
      for (let candidate of candidates) {
        if (/^file:\/\//i.test(candidate)) candidate = candidate.replace(/^file:\/\//i, "");
        else if (SCHEME.test(candidate)) continue;
        // Every tool (MCP and extension tools included), not only the built-ins handled below.
        for (const r of pathReadings(candidate).literal.concat(pathReadings(candidate).parts)) {
          if (deniedPath(r, cwd)) return deny(tool, `denied path ${r}`);
          if (isSecret(real(expand(r, cwd)))) return deny(tool, `secret path ${r}`);
        }
      }
    }
    if ((tool === "bash" || tool === "eval") && typeof (input.command ?? input.code) === "string") {
      const command = String(input.command ?? input.code).replace(/~(?=\/)/g, HOME);
      for (const prefix of DENY_PATHS) {
        const absolute = real(expand(prefix, cwd));
        if (command.includes(prefix) || command.includes(absolute)) return deny(tool, `command references denied path ${prefix}`);
      }
    }

    if (READ_TOOLS.has(tool)) {
      const raw = input.path;
      const paths = typeof raw === "string" && raw ? [raw] : Array.isArray(raw) && raw.length ? raw : raw === undefined || raw === "" ? ["."] : null;
      if (!paths || !paths.every((p): p is string => typeof p === "string")) return deny(tool, "bad path");
      for (const p of paths) {
        const blocked = checkRead(tool, p, cwd);
        if (blocked) return blocked;
      }
      // Pi's find takes a glob `pattern` relative to `path`; `../` or an absolute pattern escapes it.
      if ((tool === "find" || tool === "glob") && typeof input.pattern === "string" && input.pattern) {
        if (SCHEME.test(input.pattern)) return deny(tool, `URI pattern: ${input.pattern}`);
        const base = paths.length === 1 && !SCHEME.test(paths[0]) ? expand(paths[0], cwd) : cwd;
        const reach = globBase(input.pattern.startsWith("~") ? expand(input.pattern, cwd) : input.pattern);
        return checkRead(tool, path.resolve(base, reach), cwd);
      }
      return undefined;
    }

    if (tool === "write" || tool === "edit") {
      // hashline/patch/apply_patch edits name their files inside `input`; cron runs use edit mode replace.
      if (tool === "edit" && "input" in input) return deny(tool, "edit payloads with embedded paths are not allowed (use path/old_string/new_string)");
      if (typeof input.path !== "string") return deny(tool, "missing path");
      const scheme = SCHEME.exec(input.path)?.[1]?.toLowerCase();
      if (scheme === "xd" && tool === "write" && !nested) {
        // omp device dispatch: `write xd://<tool>` with the tool's JSON arguments as content.
        const target = input.path.slice("xd://".length).split(/[/?#]/)[0];
        let args: unknown;
        try {
          args = JSON.parse(typeof input.content === "string" && input.content.trim() ? input.content : "{}");
        } catch {
          return deny(tool, `xd://${target}: arguments are not JSON`);
        }
        if (!target || !args || typeof args !== "object" || Array.isArray(args)) return deny(tool, `xd://${target}: bad dispatch`);
        return check(target, args as Record<string, unknown>, true);
      }
      if (scheme === "file") return checkWrite(tool, real(expand(input.path.replace(/^file:\/\//i, ""), cwd)));
      if (scheme) return deny(tool, `write to a URI: ${input.path}`);
      return checkWrite(tool, real(expand(input.path, cwd)));
    }

    if (tool === "ast_edit") {
      const paths = Array.isArray(input.paths) ? input.paths : typeof input.paths === "string" ? [input.paths] : typeof input.path === "string" ? [input.path] : [];
      if (!paths.length) return deny(tool, "missing paths");
      for (const raw of paths) {
        if (typeof raw !== "string") return deny(tool, "bad paths");
        if (SCHEME.test(raw)) return deny(tool, `write to a URI: ${raw}`);
        for (const r of [...pathReadings(raw).literal, ...pathReadings(raw).parts]) {
          const blocked = checkWrite(tool, real(expand(globBase(r), cwd)));
          if (blocked) return blocked;
        }
      }
      return undefined;
    }

    if (tool === "eval") {
      // omp's eval runs Python/JS with file, process and network access: shell-equivalent, so it
      // follows bash "open" (where `python3 -c` is already possible); the substring checks below are
      // a tripwire, not a boundary.
      if (bashPolicy !== "open") return deny(tool, "eval is disabled unless bash is open for this step");
      const code = typeof input.code === "string" ? input.code : JSON.stringify(input);
      for (const sp of SECRET_PATHS) {
        const rel = sp.startsWith(HOME + "/") ? sp.slice(HOME.length + 1) : sp;
        if (code.includes(sp) || code.includes(rel)) return deny(tool, `code references secret path ${sp}`);
      }
      if (SECRET_NAME.test(code) || /\bsecrets?\.json\b|\bauth\.json\b|\bagent\.db\b/.test(code)) return deny(tool, "code references a secret file");
      return undefined;
    }

    if (tool === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (bashPolicy === "deny") return deny(tool, "bash is disabled for this step");
      const bashCwd = typeof input.cwd === "string" && input.cwd ? expand(input.cwd, cwd) : cwd;
      if (typeof input.cwd === "string" && input.cwd && isSecret(real(bashCwd))) return deny(tool, `secret path ${bashCwd}`);
      const lowered = command.replace(/~(?=\/)/g, HOME);
      for (const s of SECRET_PATHS) {
        // absolute form, and the home-relative form (e.g. `cat .ssh/id_ed25519` from ~)
        const rel = s.startsWith(HOME + "/") ? s.slice(HOME.length + 1) : s;
        if (lowered.includes(s) || command.includes(rel)) return deny(tool, `command references secret path ${s}`);
      }
      if (SECRET_NAME.test(command) || /\bsecrets?\.json\b|\bauth\.json\b|\bagent\.db\b/.test(command)) {
        return deny(tool, "command references a secret file");
      }
      const argv = words(command) ?? command.trim().split(/\s+/);
      if (argv.some((w) => NETWORK_BINARIES.has(path.basename(w)))) return deny(tool, "raw network tools are blocked");
      if (bashPolicy === "open") return undefined;

      if (SHELL_META.test(command)) return deny(tool, "only a single simple command is allowed (no ; | & $ ` < > * ? etc.)");
      if (!words(command)) return deny(tool, "unbalanced quotes");
      // An explicit cwd (omp's bash `cwd`) must itself be inside the write roots, like an operand.
      if (typeof input.cwd === "string" && input.cwd && !writeRoots.some((r) => within(real(bashCwd), r))) {
        return deny(tool, `bash cwd outside allowed roots: ${bashCwd}`);
      }
      const bin = path.basename(argv[0] ?? "");
      if (!bashPolicy.allow.includes(bin)) return deny(tool, `command "${bin}" not in allowlist [${bashPolicy.allow.join(", ")}]`);
      // Every operand (and --flag=value) must resolve inside the write roots — keeps the step in its lane.
      for (const arg of argv.slice(1)) {
        const operand = arg.startsWith("-") ? (arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : "") : arg;
        if (!operand) continue;
        const p = real(expand(operand, bashCwd));
        if (isSecret(p)) return deny(tool, `secret path ${p}`);
        if (!writeRoots.some((r) => within(p, r))) return deny(tool, `path outside allowed roots: ${p}`);
      }
      return undefined;
    }
    return undefined;
  };

  pi.on("tool_call", async (event) => check(event.toolName, (event.input ?? {}) as Record<string, unknown>, false));

  // Show the model only the step's tools (omp adds extension/MCP tools regardless of --tools).
  if (toolAllow) {
    const api = pi as unknown as { getActiveTools?: () => string[]; setActiveTools?: (names: string[]) => unknown };
    const prune = async () => {
      if (!api.getActiveTools || !api.setActiveTools) return;
      const active = api.getActiveTools();
      const kept = active.filter((t) => toolAllow.has(t));
      if (kept.length !== active.length) await api.setActiveTools(kept);
    };
    pi.on("session_start", prune as never);
    pi.on("before_agent_start", prune as never);
  }
}

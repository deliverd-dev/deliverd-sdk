// A hook for Claude Code, Codex, Cursor and Google Antigravity that checks a Deliverd gate before
// the agent runs a shell command or calls an MCP tool your rules name, and
// records what ran afterwards.
//
//   node .deliverd/gate.mjs claude pre     (Claude Code PreToolUse)
//   node .deliverd/gate.mjs claude post    (Claude Code PostToolUse)
//   node .deliverd/gate.mjs codex pre      (Codex PreToolUse)
//   node .deliverd/gate.mjs codex post     (Codex PostToolUse)
//   node .deliverd/gate.mjs cursor pre     (Cursor beforeShellExecution, beforeMCPExecution)
//   node .deliverd/gate.mjs antigravity pre   (Antigravity PreToolUse)
//   node .deliverd/gate.mjs antigravity post  (Antigravity PostToolUse)
//
// No dependencies: every one of these agents already runs Node, and a hook
// that installs packages before every tool call is slow and has a supply chain.
//
// The same pack as the GitHub Copilot hooks, for the other three agents. It
// asks once and answers inside 20 seconds; when the answer is "a person
// decides" it refuses the call with the link, and the same call in the same
// session finds the same decision once somebody has approved it. Claude Code
// and Codex give a hook ten minutes, so `DELIVERD_HOOK_WAIT_SECONDS` lets the
// hook wait for the person instead.
//
// Allowing never overrides the agent's own permission prompts: a yes from
// Deliverd is your organisation's authorisation, and the agent may still ask
// its user. Only a refusal is ever written back.
//
// Exported functions are pure where they can be, so the tests exercise them
// without a network; `main()` is the only part that reads stdin and exits.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HOSTED = "https://deliverd.dev";
export const TIMEOUT_MS = 20_000;
/** The longest a hook may wait for a person: under the ten minutes Claude Code and Codex allow. */
export const MAX_WAIT_SECONDS = 540;
export const AGENTS = ["claude", "codex", "cursor", "antigravity"];
const SHELLS = new Set(["bash", "shell", "local_shell", "exec_command", "powershell"]);
/**
 * Antigravity's own tools, as its hooks name them (antigravity.google/docs/hooks)
 * and as its SDK does (`BuiltinTools`). `run_command` is the shell; the rest
 * are never gated. Anything not listed is taken to be an MCP tool.
 */
export const ANTIGRAVITY_BUILTINS = new Set([
  "view_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "list_dir", "find_by_name",
  "grep_search", "search_web", "read_url_content", "manage_task", "schedule", "list_permissions", "ask_permission",
  "invoke_subagent", "define_subagent", "send_message", "manage_subagents", "ask_question", "generate_image",
  "list_directory", "search_directory", "find_file", "create_file", "edit_file", "run_workflow", "finish", "start_subagent",
]);
/** Antigravity's file tools and whether each reads or writes. */
const ANTIGRAVITY_FILE_TOOLS = { write_to_file: "write", replace_file_content: "write", multi_replace_file_content: "write", create_file: "write", edit_file: "write", view_file: "read" };
const HERE = dirname(fileURLToPath(import.meta.url));
/** Raised when what the gate sends changes, so Deliverd can tell which hook a machine runs. */
export const HOOK_VERSION = "2.0.0";

/**
 * The rules file, compiled. A pattern that does not compile is a mistake to
 * hear about, not skip. A rule has one of:
 *
 * - `match`: a regular expression over a shell command, and every program in it;
 * - `tool`: a regular expression over an MCP tool's name;
 * - `paths`: globs of files, with `access` "write" (changed, moved or deleted,
 *   by a file tool or a command) or "read" (read or changed), and `except`;
 * - `unreadable: true`: a command Deliverd could not read all of.
 *
 * The list carries `hash`, the first 16 hex of the file's SHA-256, which
 * every gate reports so Deliverd can show when a machine's rules change.
 */
export function loadRules(text, env = process.env) {
  const { rules } = JSON.parse(text);
  const compiled = rules.map((rule) => compileRule(rule, env));
  compiled.hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return compiled;
}

export function compileRule(rule, env = process.env) {
  return {
    ...rule,
    pattern: rule.match ? new RegExp(rule.match, "i") : null,
    toolPattern: rule.tool ? new RegExp(rule.tool, "i") : null,
    globs: rule.paths ? compileGlobs(rule.paths, env) : null,
    exceptGlobs: rule.except ? compileGlobs(rule.except, env) : null,
  };
}

/** Keys sorted at every depth, so the same arguments are always the same text. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function parseMaybe(value) {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return { value };
  }
}

/**
 * An MCP tool's server and name, from `mcp__server__tool` (Claude Code,
 * Codex) or a bare name with the server beside it (Cursor). Deliverd's own
 * tools are never gated: asking the gate whether you may ask the gate is a
 * loop, not a control.
 */
export function mcpTool(name, server) {
  const parts = String(name).split("__");
  const [srv, tool] = parts[0] === "mcp" && parts.length >= 3 ? [parts[1], parts.slice(2).join("__")] : [server ?? "", String(name)];
  if (/^deliverd$/i.test(srv ?? "")) return null;
  return { server: srv ?? "", tool, qualified: srv ? `${srv}__${tool}` : tool };
}

/**
 * An Antigravity tool call: `toolCall` with `name` and `args` (PascalCase,
 * `CommandLine` for a shell command), the conversation as the session.
 * Antigravity does not document how an MCP tool is named to a hook, so the
 * server is read from the call when it says (`serverName`, as its SDK carries
 * it), else from `server/tool` or `mcp__server__tool`, else left empty and the
 * rules match the bare tool name. A name in Deliverd's own namespace
 * (`deliverd_…`, as a plugin's tools are prefixed) is never gated.
 */
export function readAntigravityCall(event) {
  const toolCall = event.toolCall ?? {};
  const name = String(toolCall.name ?? "");
  const args = parseMaybe(toolCall.args);
  const sessionId = String(event.conversationId ?? "");
  const cwd = String(args.Cwd ?? event.workspacePaths?.[0] ?? "");
  const result = event.error ? { is_error: true, error: String(event.error) } : null;
  if (!name) return null;
  if (name === "run_command") {
    const command = typeof args.CommandLine === "string" ? args.CommandLine : "";
    if (!command.trim()) return null;
    // "bash" in the gate input: the registered schema names shells, not tools.
    return { kind: "shell", tool: "bash", command, sessionId, cwd, result };
  }
  if (ANTIGRAVITY_FILE_TOOLS[name]) {
    const path = args.TargetFile ?? args.AbsolutePath ?? args.FilePath ?? args.Path;
    if (typeof path !== "string" || !path) return null;
    const access = ANTIGRAVITY_FILE_TOOLS[name];
    const detail = access === "write" ? describeWrite(args.CodeContent ?? args.ReplacementContent ?? args.ReplacementChunks) : "";
    return fileShape(access, [path], `${access === "write" ? "write" : "read"} ${path}${detail}`, sessionId, cwd, result);
  }
  if (ANTIGRAVITY_BUILTINS.has(name) || /^browser_/.test(name)) return null;
  const slash = name.indexOf("/");
  const server = toolCall.serverName ?? toolCall.server_name ?? (slash > 0 ? name.slice(0, slash) : undefined);
  const bare = slash > 0 && !toolCall.serverName && !toolCall.server_name ? name.slice(slash + 1) : name;
  if (/^deliverd_/i.test(bare)) return null;
  const mcp = mcpTool(bare, server);
  if (!mcp) return null;
  return { kind: "mcp", tool: "mcp", name: mcp.qualified, arguments: args, command: `${mcp.qualified} ${canonicalJson(args)}`, sessionId, cwd, result };
}

/** An argv as one command line, quoting only where a word needs it. `bash -lc "…"` is its script. */
export function fromArgv(argv) {
  if (argv.length >= 3 && SHELL_NAMES.has(progName(argv[0])) && /^-[a-zA-Z]*c$/.test(argv[1])) return argv[2];
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}

const clip = (text, n) => {
  const s = String(text ?? "");
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** A few lines of what is being written, so the person deciding sees it. */
function describeWrite(content) {
  if (content == null) return "";
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return `\n${clip(text, 1500)}`;
}

function fileShape(access, paths, command, sessionId, cwd, result) {
  return { kind: "file", tool: "file", access, paths, command: clip(command, 4000), sessionId, cwd, result };
}

/** Paths an `apply_patch` names: added, updated, deleted and moved-to files. */
export function patchPaths(patch) {
  return [...String(patch ?? "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map((m) => (m[1] ?? m[2]).trim());
}

/**
 * A file the agent reads or writes through its own tools: Claude Code's
 * Edit, Write, MultiEdit, NotebookEdit and Read, Codex's apply_patch,
 * Cursor's beforeReadFile. Undefined when the tool is not a file tool.
 */
export function fileCall(agent, event, toolName, sessionId, cwd, result) {
  const input = parseMaybe(event.tool_input);
  if (agent === "cursor" && event.hook_event_name === "beforeReadFile") {
    const path = event.file_path ?? input.file_path;
    return path ? fileShape("read", [String(path)], `read ${path}`, sessionId, cwd, result) : null;
  }
  switch (toolName) {
    case "Edit":
      return input.file_path ? fileShape("write", [input.file_path], `edit ${input.file_path}: replace ${JSON.stringify(clip(input.old_string, 600))} with ${JSON.stringify(clip(input.new_string, 1200))}`, sessionId, cwd, result) : null;
    case "MultiEdit":
      return input.file_path ? fileShape("write", [input.file_path], `edit ${input.file_path}: ${(input.edits ?? []).map((e) => `replace ${JSON.stringify(clip(e.old_string, 200))} with ${JSON.stringify(clip(e.new_string, 400))}`).join("; ")}`, sessionId, cwd, result) : null;
    case "Write":
      return input.file_path ? fileShape("write", [input.file_path], `write ${input.file_path}${describeWrite(input.content)}`, sessionId, cwd, result) : null;
    case "NotebookEdit":
      return input.notebook_path ? fileShape("write", [input.notebook_path], `edit ${input.notebook_path}${describeWrite(input.new_source)}`, sessionId, cwd, result) : null;
    case "Read":
      return input.file_path ? fileShape("read", [input.file_path], `read ${input.file_path}`, sessionId, cwd, result) : null;
    case "apply_patch": {
      const patch = input.input ?? input.patch ?? (Array.isArray(input.command) ? input.command.slice(1).join("\n") : input.command);
      const paths = patchPaths(patch);
      return paths.length ? fileShape("write", paths, `apply a patch to ${paths.join(", ")}${describeWrite(patch)}`, sessionId, cwd, result) : null;
    }
    default:
      return undefined;
  }
}

/**
 * The call, from what each agent sends. Claude Code and Codex send
 * `tool_name` and `tool_input`; Cursor sends `command` for a shell and
 * `tool_name` with `tool_input` as a JSON string for MCP. Anything that is
 * neither a shell command nor an MCP tool comes back null.
 */
export function readCall(agent, event) {
  if (agent === "antigravity") return readAntigravityCall(event);
  const sessionId = String(event.session_id ?? event.conversation_id ?? event.sessionId ?? "");
  const cwd = String(event.cwd ?? event.workspace_roots?.[0] ?? "");
  const result = event.tool_response ?? null;
  const toolName = String(event.tool_name ?? "");
  const cursorShell = agent === "cursor" && (event.hook_event_name === "beforeShellExecution" || (typeof event.command === "string" && !toolName));

  if (cursorShell || SHELLS.has(toolName.toLowerCase())) {
    const input = parseMaybe(event.tool_input);
    const raw = cursorShell ? event.command : input.command;
    const command = Array.isArray(raw) ? fromArgv(raw.map(String)) : typeof raw === "string" ? raw : "";
    if (!command.trim()) return null;
    return { kind: "shell", tool: toolName.toLowerCase() === "powershell" ? "powershell" : "bash", command, sessionId, cwd, result };
  }

  const file = fileCall(agent, event, toolName, sessionId, cwd, result);
  if (file !== undefined) return file;

  const mcp = toolName.startsWith("mcp__") || (agent === "cursor" && toolName) ? mcpTool(toolName, event.server ?? event.mcp_server) : null;
  if (!mcp) return null;
  const args = parseMaybe(event.tool_input);
  return {
    kind: "mcp",
    tool: "mcp",
    name: mcp.qualified,
    arguments: args,
    // What the rule's description and the person deciding read: the tool, then its arguments.
    command: `${mcp.qualified} ${canonicalJson(args)}`,
    sessionId,
    cwd,
    result,
  };
}

// ---------------------------------------------------------------------------
// Reading a shell command the way the shell will run it.
//
// A rule is a pattern over a command, and an agent that is refused tends to
// try again with a different spelling: `"terraform" apply`, `g\it push`,
// `t=terraform; $t apply`, `bash -c "…"`, a script it just wrote. So before a
// rule is matched, the command is read into the programs it runs: quotes
// removed, escapes and `$'\x67'` decoded, variables set earlier in the same
// command folded in, `bash -c`, `eval`, `$(…)`, backticks, heredocs,
// `sudo`/`env`/`xargs`/`timeout`/`find -exec` and package scripts read as the
// programs they run, and script files read from disk. Rules are matched
// against the command as typed and against every program in it.
//
// What cannot be read is said, not guessed: a program whose name is only
// known when it runs, something piped into a shell, a script file that is not
// there. The `unreadable` rule in rules.json turns that into a gate.
// ---------------------------------------------------------------------------

const SUB = "\u0000";
const MAX_DEPTH = 8;
const MAX_SCRIPT_BYTES = 256 * 1024;
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "fish"]);
const INLINE_CODE = { python: ["-c"], python3: ["-c"], node: ["-e", "--eval", "-p", "--print"], deno: ["eval"], bun: ["-e", "--eval"], perl: ["-e", "-E"], ruby: ["-e"], php: ["-r"] };
/** Programs whose operands are only read. Everything else is taken to write to its operands. */
const READ_ONLY = new Set([
  "cat", "less", "more", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "ack", "ls", "dir", "wc", "diff", "cmp", "comm", "file", "stat",
  "jq", "yq", "echo", "printf", "pwd", "which", "where", "type", "whoami", "id", "date", "sort", "uniq", "cut", "tr", "column", "nl", "od",
  "xxd", "hexdump", "strings", "du", "df", "tree", "realpath", "readlink", "basename", "dirname", "test", "[", "[[", "true", "false", "sleep",
  "cd", "pushd", "popd", "exit", "return", "set", "unset", "shift", "wait", "read", "history", "alias", "hash", "uname", "hostname", "ps",
  "sha256sum", "sha1sum", "md5sum", "shasum", "base64", "awk", "nproc", "free", "uptime", "printenv", "get-content", "select-string",
  "get-childitem", "test-path", "write-output", "write-host", "bat", "fd", "locate", "lsof", "whereis", "man", "help", "tldr",
]);
/** Commands that run another command: how many words they take before it. */
const LAUNCHERS = {
  sudo: ["-u", "-g", "-U", "-C", "-D", "-h", "-p", "-r", "-t", "-T"], doas: ["-u", "-C"], nohup: [], setsid: [], time: [], command: [], builtin: [],
  exec: ["-a"], unbuffer: [], caffeinate: [], nocorrect: [], noglob: [], nice: ["-n"], ionice: ["-c", "-n", "-p"], stdbuf: ["-i", "-o", "-e"],
  chrt: ["-p"], taskset: [], watch: ["-n", "-d"], npx: ["-p", "--package"], pnpx: [], bunx: [], uvx: ["--from", "--with"], flock: ["-w", "-E"],
  runuser: ["-u", "-g"], script: [], strace: ["-o", "-e", "-p"], ltrace: ["-o", "-e"], firejail: [], "sandbox-exec": ["-f", "-p"],
};
const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
const GIT_WRITES = new Set(["checkout", "restore", "rm", "mv", "apply", "am", "reset", "clean", "stash", "switch", "merge", "rebase", "cherry-pick", "revert", "pull", "update-index"]);
/** Programs that remove what they name: removing a folder removes everything a rule names inside it. */
const DELETERS = new Set(["rm", "rmdir", "unlink", "shred", "mv", "move", "remove-item", "del", "erase", "rd", "ri"]);
const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_BUILTINS = new Set(["install", "i", "add", "remove", "rm", "uninstall", "update", "up", "upgrade", "publish", "pack", "link", "unlink", "init", "create", "exec", "dlx", "x", "ci", "audit", "outdated", "list", "ls", "why", "info", "view", "config", "login", "logout", "whoami", "version", "help", "cache", "store", "rebuild", "prune", "dedupe", "deploy", "patch", "import", "fetch", "env", "workspace", "workspaces", "set", "get", "node", "dev"]);

export function progName(word) {
  const base = String(word ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  return base.toLowerCase().replace(/\.(exe|com|bat|cmd|ps1)$/, "");
}

function ansiC(src, i) {
  let out = "";
  const n = src.length;
  while (i < n && src[i] !== "'") {
    if (src[i] !== "\\") { out += src[i++]; continue; }
    const e = src[i + 1];
    const simple = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
    if (e in simple) { out += simple[e]; i += 2; continue; }
    let m;
    if ((m = /^x([0-9a-fA-F]{1,2})/.exec(src.slice(i + 1)))) { out += String.fromCharCode(parseInt(m[1], 16)); i += 1 + m[0].length; continue; }
    if ((m = /^u([0-9a-fA-F]{1,4})/.exec(src.slice(i + 1)))) { out += String.fromCodePoint(parseInt(m[1], 16)); i += 1 + m[0].length; continue; }
    if ((m = /^U([0-9a-fA-F]{1,8})/.exec(src.slice(i + 1)))) { out += String.fromCodePoint(Math.min(parseInt(m[1], 16), 0x10ffff)); i += 1 + m[0].length; continue; }
    if ((m = /^([0-7]{1,3})/.exec(src.slice(i + 1)))) { out += String.fromCharCode(parseInt(m[1], 8)); i += 1 + m[0].length; continue; }
    if (e === "c" && src[i + 2]) { out += String.fromCharCode(src.charCodeAt(i + 2) & 31); i += 3; continue; }
    out += "\\" + (e ?? ""); i += 2;
  }
  return [out, i + 1];
}

/** The index of the `)` that closes the `(` at `open`, skipping quotes. */
function closeParen(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") { i++; continue; }
    if (c === "'") { const j = src.indexOf("'", i + 1); i = j === -1 ? src.length : j; continue; }
    if (c === '"') { for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === "\\") i++; continue; }
    if (c === "`") { const j = closeBacktick(src, i + 1); i = j; continue; }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return src.length;
}
function closeBacktick(src, i) {
  for (; i < src.length; i++) {
    if (src[i] === "\\") { i++; continue; }
    if (src[i] === "`") return i;
  }
  return src.length;
}

function readDollar(src, i, word, vars, run) {
  const next = src[i + 1];
  if (next === "(" && src[i + 2] === "(") {
    const j = closeParen(src, i + 1);
    word.value += src.slice(i, j + 1);
    return j + 1;
  }
  if (next === "(") {
    const j = closeParen(src, i + 1);
    substitute(word, run(src.slice(i + 2, j)));
    return j + 1;
  }
  if (next === "{") {
    const j = src.indexOf("}", i + 2);
    const end = j === -1 ? src.length : j;
    const inner = src.slice(i + 2, end);
    const m = /^([A-Za-z_]\w*)(?:(:?[-=])(.*))?$/s.exec(inner);
    if (m && vars[m[1]] != null) word.value += vars[m[1]];
    else if (m && m[2] != null) word.value += m[3];
    else { word.value += "${" + inner + "}"; word.unresolved = true; }
    return end + 1;
  }
  const m = /^[A-Za-z_]\w*/.exec(src.slice(i + 1));
  if (m) {
    if (vars[m[0]] != null) word.value += vars[m[0]];
    else { word.value += "$" + m[0]; word.unresolved = true; }
    return i + 1 + m[0].length;
  }
  if (next && /[0-9@*#?$!-]/.test(next)) { word.value += "$" + next; word.unresolved = true; return i + 2; }
  word.value += "$";
  return i + 1;
}

function readDouble(src, i, word, vars, run) {
  while (i < src.length && src[i] !== '"') {
    const c = src[i];
    if (c === "\\") {
      const e = src[i + 1];
      if (e === "\n") { i += 2; continue; }
      if (e === "$" || e === "`" || e === '"' || e === "\\") { word.value += e; i += 2; continue; }
      word.value += "\\"; i++; continue;
    }
    if (c === "$") { i = readDollar(src, i, word, vars, run); continue; }
    if (c === "`") { const j = closeBacktick(src, i + 1); substitute(word, run(src.slice(i + 1, j))); i = j + 1; continue; }
    word.value += c; i++;
  }
  return i + 1;
}

/** A substitution's output where it is known (`$(echo npm)`), else a mark that it is not. */
function substitute(word, output) {
  if (typeof output === "string") word.value += output.replace(/\n+$/, "");
  else { word.value += SUB; word.sub = true; }
}

/**
 * Words, operators and redirections. `run` reads a substitution's command and
 * returns its output when that is known. With `stop`, it returns at the end
 * of the first simple command, so an assignment there is known to the next.
 */
export function lexShell(src, vars = {}, run = () => null, from = 0, stop = false, state = { heredocs: [] }) {
  const tokens = [];
  const n = src.length;
  const heredocs = state.heredocs;
  let word = null;
  let i = from;
  const start = () => { if (!word) word = { value: "", sub: false, unresolved: false, quoted: false }; };
  const end = () => { if (word) { tokens.push({ type: "word", ...word }); word = null; } };
  while (i < n) {
    const c = src[i];
    if (c === "\\") {
      if (src[i + 1] === "\n") { i += 2; continue; }
      if (src[i + 1] === "\r" && src[i + 2] === "\n") { i += 3; continue; }
      start(); word.quoted = true; word.value += src[i + 1] ?? ""; i += 2; continue;
    }
    if (c === "'") { start(); word.quoted = true; const j = src.indexOf("'", i + 1); const e = j === -1 ? n : j; word.value += src.slice(i + 1, e); i = e + 1; continue; }
    if (c === "$" && src[i + 1] === "'") { start(); word.quoted = true; const [text, next] = ansiC(src, i + 2); word.value += text; i = next; continue; }
    if (c === '"') { start(); word.quoted = true; i = readDouble(src, i + 1, word, vars, run); continue; }
    if (c === "$") { start(); i = readDollar(src, i, word, vars, run); continue; }
    if (c === "`") { start(); const j = closeBacktick(src, i + 1); substitute(word, run(src.slice(i + 1, j))); i = j + 1; continue; }
    if ((c === "<" || c === ">") && src[i + 1] === "(") {
      // Process substitution: the inner command runs; the word is a path nobody chose.
      start(); const j = closeParen(src, i + 1); run(src.slice(i + 2, j)); word.value += SUB; word.sub = true; i = j + 1; continue;
    }
    if (c === "#" && !word) { while (i < n && src[i] !== "\n") i++; continue; }
    if (c === "\n") {
      end();
      tokens.push({ type: "op", value: "\n" });
      i++;
      while (heredocs.length) {
        const h = heredocs.shift();
        const lines = [];
        while (i < n) {
          let e = src.indexOf("\n", i);
          if (e === -1) e = n;
          const line = src.slice(i, e).replace(/\r$/, "");
          i = e + 1;
          const text = h.strip ? line.replace(/^\t+/, "") : line;
          if (text === h.delim) break;
          lines.push(text);
        }
        h.token.body = lines.join("\n");
      }
      if (stop) return { tokens, next: i };
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { end(); i++; continue; }
    const two = src.slice(i, i + 2);
    if (src.slice(i, i + 3) === "<<<") { end(); tokens.push({ type: "redir", op: "<<<" }); i += 3; continue; }
    if (two === "<<") {
      end(); i += 2;
      let strip = false;
      if (src[i] === "-") { strip = true; i++; }
      while (src[i] === " " || src[i] === "\t") i++;
      let delim = "";
      while (i < n && !/[\s;&|<>()]/.test(src[i])) {
        if (src[i] === "'" || src[i] === '"') { const q = src[i]; const j = src.indexOf(q, i + 1); const e = j === -1 ? n : j; delim += src.slice(i + 1, e); i = e + 1; }
        else if (src[i] === "\\") { delim += src[i + 1] ?? ""; i += 2; }
        else delim += src[i++];
      }
      const token = { type: "redir", op: "<<", body: "" };
      tokens.push(token);
      heredocs.push({ delim, strip, token });
      continue;
    }
    if (two === "&&" || two === "||" || two === ";;") { end(); tokens.push({ type: "op", value: two }); i += 2; if (stop) return { tokens, next: i }; continue; }
    if (two === "|&") { end(); tokens.push({ type: "op", value: "|" }); i += 2; if (stop) return { tokens, next: i }; continue; }
    if (two === "&>") { end(); tokens.push({ type: "redir", op: ">" }); i += 2; if (src[i] === ">") i++; continue; }
    if (c === ">" || c === "<") {
      if (word && !word.quoted && /^\d+$/.test(word.value)) word = null;
      else end();
      i++;
      let op = c;
      if (c === ">" && src[i] === ">") { op = ">>"; i++; }
      else if (c === ">" && src[i] === "|") i++;
      else if (src[i] === "&") { i++; while (i < n && /[\d-]/.test(src[i])) i++; continue; }
      else if (c === "<" && src[i] === ">") { op = "<>"; i++; }
      tokens.push({ type: "redir", op });
      continue;
    }
    if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") { end(); tokens.push({ type: "op", value: c === "(" || c === ")" ? ";" : c }); i++; if (stop) return { tokens, next: i }; continue; }
    start(); word.value += c; i++;
  }
  end();
  return stop ? { tokens, next: n } : tokens;
}

/** Plain words, as a launcher's string argument (`env -S "…"`) splits them. */
function splitWords(text) {
  return lexShell(String(text ?? "")).filter((t) => t.type === "word").map((t) => t.value);
}

function skipOptions(argv, withValue) {
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-") && argv[i] !== "-") {
    if (argv[i] === "--") { i++; break; }
    const flag = argv[i].split("=")[0];
    i += withValue.includes(flag) && !argv[i].includes("=") ? 2 : 1;
  }
  return argv.slice(i);
}

const operands = (argv) => argv.slice(1).filter((a) => a && !a.startsWith("-")).concat(argv.slice(1).filter((a) => /^-[^=]+=./.test(a)).map((a) => a.slice(a.indexOf("=") + 1)));

/** Quoted strings and path-looking words in a script's own text: what an interpreter could touch. */
function pathsInCode(code) {
  const found = new Set();
  for (const m of String(code).matchAll(/(["'`])((?:(?!\1)[^\\\n]|\\.){1,400})\1/g)) found.add(m[2]);
  for (const m of String(code).matchAll(/(?:^|[\s(=,])((?:~|\.{1,2}|[A-Za-z]:)?[\\/][^\s"'`;|&<>()]+|[\w.-]+\/[^\s"'`;|&<>()]+)/g)) found.add(m[1]);
  return [...found];
}

/**
 * Every program a shell command runs. Returns `programs` (each with its
 * words, the text a rule is matched against, and what it reads and writes),
 * `texts` (the command as typed, then each program), the paths it writes and
 * reads, and `opaque`: what could not be read.
 */
export function readShell(command, options = {}) {
  const ctx = {
    cwd: options.cwd || process.cwd(),
    env: options.env ?? process.env,
    vars: {},
    programs: [],
    opaque: [],
    readFile: options.readFile ?? defaultReadFile,
  };
  readScript(String(command ?? ""), ctx, 0, null);
  const texts = [String(command ?? ""), ...ctx.programs.flatMap((p) => [p.text, ...(p.extra ?? [])])].filter((t, i, all) => t && all.indexOf(t) === i);
  return {
    programs: ctx.programs,
    texts,
    writes: ctx.programs.flatMap((p) => p.writes.map((path) => ({ path, cwd: p.cwd }))),
    reads: ctx.programs.flatMap((p) => p.reads.map((path) => ({ path, cwd: p.cwd }))),
    deletes: ctx.programs.flatMap((p) => p.deletes.map((path) => ({ path, cwd: p.cwd }))),
    opaque: [...new Set(ctx.opaque)],
  };
}

function defaultReadFile(path) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Reads a script one simple command at a time. Returns what the last command printed, when that is known. */
function readScript(src, ctx, depth, stdin) {
  if (depth > MAX_DEPTH) { ctx.opaque.push("it nests commands deeper than Deliverd reads"); return null; }
  const run = (inner) => readScript(inner, ctx, depth + 1, null);
  let piped = null;
  let last = null;
  let i = 0;
  const state = { heredocs: [] };
  // A pipeline runs once it has ended, so a heredoc read on a later line is known to its first command.
  let pipeline = [];
  const runPipeline = () => {
    for (const { seg, op } of pipeline) {
      const result = runSegment(seg, ctx, depth, piped, stdin);
      piped = op === "|" ? result : null;
      if (seg.words.length) last = result;
    }
    pipeline = [];
  };
  while (i < src.length) {
    const { tokens, next } = lexShell(src, ctx.vars, run, i, true, state);
    i = next;
    const seg = { words: [], redirs: [] };
    let op = null;
    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t];
      if (token.type === "op") { op = token.value; continue; }
      if (token.type === "redir") {
        if (token.op === "<<") { seg.redirs.push({ op: "<<", token }); continue; }
        const target = tokens[t + 1]?.type === "word" ? tokens[++t] : null;
        seg.redirs.push({ op: token.op, target: target?.value ?? "", sub: target?.sub });
        continue;
      }
      seg.words.push(token);
    }
    pipeline.push({ seg, op });
    if (op !== "|" || i >= src.length) runPipeline();
  }
  runPipeline();
  return typeof last?.stdout === "string" ? last.stdout : null;
}

const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "coproc"]);
const SKIP_SEGMENT = new Set(["fi", "done", "esac", "for", "select", "case", "function", "in"]);

function runSegment(seg, ctx, depth, piped, outerStdin) {
  let words = seg.words.slice();
  while (words.length && !words[0].quoted && KEYWORDS.has(words[0].value)) words.shift();
  while (words.length && !words[words.length - 1].quoted && (words[words.length - 1].value === "}" || words[words.length - 1].value === "fi" || words[words.length - 1].value === "done")) words.pop();
  if (words.length && !words[0].quoted && SKIP_SEGMENT.has(words[0].value)) return null;
  // Assignments before the command: remembered for the rest of the command, as the shell would.
  while (words.length && !words[0].quoted && /^[A-Za-z_]\w*=/.test(words[0].value)) {
    const [name, ...rest] = words[0].value.split("=");
    ctx.vars[name] = rest.join("=");
    words.shift();
  }
  if (!words.length) return null;
  const head = words[0];
  if (/^[A-Za-z_]\w*=/.test(head.value) && head.quoted) {
    // `"x=1"` is a command named x=1. Rare; keep it.
  }
  let argv0 = head.value;
  if (head.unresolved && !head.sub) argv0 = argv0.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, name) => ctx.env[name] ?? all);
  if (head.sub || argv0.includes(SUB) || /\$\{?[A-Za-z_@*#?0-9]/.test(argv0) && head.unresolved) {
    ctx.opaque.push("the program it runs is only known when it runs");
  }
  const argv = [argv0, ...words.slice(1).map((w) => w.value)].map((w) => w.replaceAll(SUB, "$(…)"));

  let stdin = null;
  for (const r of seg.redirs) if (r.op === "<<") stdin = r.token.body ?? "";
  for (const r of seg.redirs) if (r.op === "<<<") stdin = r.target;
  if (stdin == null && piped?.stdout != null) stdin = piped.stdout;
  const fedByPipe = !!piped && stdin == null;

  const writes = seg.redirs.filter((r) => r.op === ">" || r.op === ">>" || r.op === "<>").map((r) => r.target).filter(Boolean);
  const reads = seg.redirs.filter((r) => r.op === "<").map((r) => r.target).filter(Boolean);
  return unwrap(argv, ctx, depth, { stdin, fedByPipe, writes, reads, outerStdin });
}

function record(ctx, argv, io, extra = {}) {
  const program = { argv, text: argv.join(" "), cwd: ctx.cwd, writes: [...(io.writes ?? [])], reads: [...(io.reads ?? [])], deletes: [...(io.deletes ?? [])], ...extra };
  ctx.programs.push(program);
  return program;
}

function scriptFile(ctx, path) {
  const abs = isAbsolute(path) ? path : join(ctx.cwd, path);
  return ctx.readFile(abs);
}

function unwrap(argv, ctx, depth, io) {
  for (let guard = 0; guard < 24 && argv.length; guard++) {
    const name = progName(argv[0]);
    const rest = argv.slice(1);

    if (name in LAUNCHERS) {
      let next = skipOptions(rest, LAUNCHERS[name]);
      if ((name === "chrt" || name === "taskset") && next.length && /^[\d,x-]+$/i.test(next[0])) next = next.slice(1);
      if (name === "script") {
        const c = rest.indexOf("-c");
        if (c !== -1) { readScript(rest[c + 1] ?? "", ctx, depth + 1, null); return null; }
      }
      if (!next.length) return record(ctx, argv, io);
      argv = next;
      continue;
    }
    if (name === "env") {
      let next = rest;
      while (next.length) {
        const a = next[0];
        if (a === "-S" || a === "--split-string") { next = [...splitWords(next[1]), ...next.slice(2)]; continue; }
        if (a.startsWith("-S") && a.length > 2) { next = [...splitWords(a.slice(2)), ...next.slice(1)]; continue; }
        if (a === "-u" || a === "--unset" || a === "-C" || a === "--chdir") { next = next.slice(2); continue; }
        if (a.startsWith("-") || /^[A-Za-z_]\w*=/.test(a)) { next = next.slice(1); continue; }
        break;
      }
      if (!next.length) return record(ctx, argv, io);
      argv = next;
      continue;
    }
    if (name === "timeout") {
      const next = skipOptions(rest, ["-s", "-k", "--signal", "--kill-after"]).slice(1);
      if (!next.length) return record(ctx, argv, io);
      argv = next;
      continue;
    }
    if (name === "xargs") {
      const next = skipOptions(rest, ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace", "--max-lines"]);
      argv = next.length ? next : ["echo"];
      continue;
    }
    if (name === "eval") { readScript(rest.join(" "), ctx, depth + 1, io.stdin); return null; }
    if (name === "source" || name === ".") {
      const text = rest[0] ? scriptFile(ctx, rest[0]) : null;
      if (text == null) ctx.opaque.push(`it runs ${rest[0] ?? "a script"}, which Deliverd could not read`);
      else readScript(text, ctx, depth + 1, null);
      return record(ctx, argv, { ...io, reads: [...io.reads, ...rest.slice(0, 1)] });
    }
    if (name === "cd" || name === "pushd") {
      const target = rest.find((a) => !a.startsWith("-"));
      if (target) ctx.cwd = resolvePath(target, ctx.cwd, ctx.env);
      return record(ctx, argv, io);
    }
    if (name === "export" || name === "declare" || name === "typeset" || name === "local" || name === "readonly") {
      for (const a of rest) if (/^[A-Za-z_]\w*=/.test(a)) { const [k, ...v] = a.split("="); ctx.vars[k] = v.join("="); }
      return record(ctx, argv, io);
    }
    if (SHELL_NAMES.has(name)) return shell(argv, ctx, depth, io);
    if (name === "cmd") {
      const c = rest.findIndex((a) => /^\/[ck]$/i.test(a));
      if (c !== -1) { readScript(rest.slice(c + 1).join(" "), ctx, depth + 1, null); return null; }
      return record(ctx, argv, io);
    }
    if (name === "pwsh" || name === "powershell") return powershell(argv, ctx, io);
    if (name === "find") return find(argv, ctx, depth, io);
    if (name === "git") return git(argv, ctx, io);
    if (name in INLINE_CODE) return interpreter(argv, name, ctx, io);
    if (PACKAGE_RUNNERS.has(name)) return packageRunner(argv, name, ctx, depth, io);
    if (name === "base64" && rest.some((a) => a === "-d" || a === "--decode" || a === "-D")) {
      const out = record(ctx, argv, io);
      if (io.stdin != null) { try { out.stdout = Buffer.from(io.stdin.trim(), "base64").toString("utf8"); } catch { /* not base64 */ } }
      return out;
    }
    if (name === "echo" || name === "printf") {
      const out = record(ctx, argv, io);
      out.stdout = (name === "echo" ? skipOptions(rest, []) : rest).join(" ");
      return out;
    }
    if (name === "cat" && !rest.length && io.stdin != null) {
      const out = record(ctx, argv, io);
      out.stdout = io.stdin;
      return out;
    }
    // A script run by its path: read it, as the shell would run it.
    if (/[\\/]/.test(argv[0]) || /\.(sh|bash|zsh)$/i.test(argv[0])) {
      const text = scriptFile(ctx, argv[0]);
      if (text == null) {
        ctx.opaque.push(`it runs ${argv[0]}, which Deliverd could not read`);
        return record(ctx, argv, { ...io, reads: [...io.reads, ...operands(argv)] });
      }
      const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
      const interp = shebang ? progName(shebang[1] === "/usr/bin/env" || progName(shebang[1]) === "env" ? shebang[2] : shebang[1]) : "sh";
      if (SHELL_NAMES.has(interp)) readScript(text, ctx, depth + 1, null);
      return record(ctx, argv, { ...io, reads: [...io.reads, argv[0], ...operands(argv)] }, { extra: SHELL_NAMES.has(interp) ? [] : [text] });
    }
    return generic(argv, name, ctx, io);
  }
  return null;
}

function generic(argv, name, ctx, io) {
  const ops = operands(argv);
  const reads = [...io.reads, ...ops];
  let writes = [...io.writes];
  if (READ_ONLY.has(name)) {
    // Reads only, except where its own grammar writes: `sed -i`, `awk -i inplace`.
  } else if (name === "tee") writes.push(...ops);
  else if (name === "cp" || name === "install" || name === "rsync" || name === "ln" || name === "scp" || name === "copy" || name === "copy-item" || name === "xcopy" || name === "robocopy") {
    const t = argv.indexOf("-t") !== -1 ? argv[argv.indexOf("-t") + 1] : ops[ops.length - 1];
    if (t) writes.push(t);
  } else if (name === "dd") writes.push(...argv.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)));
  else if (name === "sed" && !argv.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))) {
    // sed without -i writes only through `w`: read its operands.
  } else writes.push(...ops);
  return record(ctx, argv, { ...io, reads, writes, deletes: DELETERS.has(name) ? ops : [] });
}

function shell(argv, ctx, depth, io) {
  const rest = argv.slice(1);
  let i = 0;
  let inline = false;
  let check = false;
  for (; i < rest.length && (rest[i].startsWith("-") || rest[i].startsWith("+")); i++) {
    const a = rest[i];
    if (a === "--") { i++; break; }
    if (/^-[a-zA-Z]*c/.test(a) && !a.startsWith("--")) inline = true;
    if (/^-[a-zA-Z]*n/.test(a) && !a.startsWith("--")) check = true;
    if (a === "-o" || a === "+o" || a === "-O" || a === "+O" || a === "--rcfile" || a === "--init-file") i++;
  }
  const args = rest.slice(i);
  if (check) return record(ctx, argv, io);
  if (inline) {
    readScript(args[0] ?? "", ctx, depth + 1, io.stdin);
    return null;
  }
  if (args.length) {
    const text = scriptFile(ctx, args[0]);
    if (text == null) ctx.opaque.push(`it runs ${args[0]}, which Deliverd could not read`);
    else readScript(text, ctx, depth + 1, null);
    return record(ctx, argv, { ...io, reads: [...io.reads, ...args] });
  }
  if (io.stdin != null) { readScript(io.stdin, ctx, depth + 1, null); return null; }
  if (io.fedByPipe) ctx.opaque.push(`it pipes something into ${progName(argv[0])}`);
  return record(ctx, argv, io);
}

function powershell(argv, ctx, io) {
  const rest = argv.slice(1);
  const e = rest.findIndex((a) => /^-(e|ec|enc|encodedcommand)$/i.test(a));
  const extra = [];
  if (e !== -1) {
    try { extra.push(Buffer.from(rest[e + 1] ?? "", "base64").toString("utf16le")); } catch { ctx.opaque.push("it runs an encoded PowerShell command"); }
  }
  const c = rest.findIndex((a) => /^-(c|command)$/i.test(a));
  if (c !== -1) extra.push(rest.slice(c + 1).join(" "));
  const f = rest.findIndex((a) => /^-(f|file)$/i.test(a));
  if (f !== -1) {
    const text = scriptFile(ctx, rest[f + 1] ?? "");
    if (text == null) ctx.opaque.push(`it runs ${rest[f + 1] ?? "a script"}, which Deliverd could not read`);
    else extra.push(text);
  }
  return record(ctx, argv, { ...io, reads: [...io.reads, ...operands(argv)] }, { extra, writes: [...io.writes, ...extra.flatMap(pathsInCode)] });
}

function find(argv, ctx, depth, io) {
  const ops = [];
  let deletes = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-delete") deletes = true;
    if (a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir") {
      const inner = [];
      for (i++; i < argv.length && argv[i] !== ";" && argv[i] !== "+"; i++) inner.push(argv[i]);
      if (inner.length) unwrap(inner, ctx, depth + 1, { writes: [], reads: [], stdin: null, fedByPipe: false });
      continue;
    }
    if (!a.startsWith("-") && !ops.length) ops.push(a);
  }
  return record(ctx, argv, { ...io, reads: [...io.reads, ...ops], writes: deletes ? [...io.writes, ...ops] : io.writes, deletes: deletes ? ops : [] });
}

function git(argv, ctx, io) {
  const clean = ["git"];
  let cwd = ctx.cwd;
  let i = 1;
  for (; i < argv.length && argv[i].startsWith("-"); i++) {
    const flag = argv[i].split("=")[0];
    if (flag === "-C" && !argv[i].includes("=")) cwd = resolvePath(argv[i + 1] ?? ".", cwd, ctx.env);
    if (GIT_GLOBAL_WITH_VALUE.has(flag) && !argv[i].includes("=")) i++;
  }
  clean.push(...argv.slice(i));
  const sub = clean[1] ?? "";
  const ops = operands(clean.slice(1));
  const saved = ctx.cwd;
  ctx.cwd = cwd;
  const program = record(ctx, clean, { ...io, reads: [...io.reads, ...ops], writes: GIT_WRITES.has(sub) ? [...io.writes, ...ops] : io.writes, deletes: sub === "rm" || sub === "clean" || sub === "mv" ? ops : [] });
  ctx.cwd = saved;
  // `git push origin +main` is a force push however it is spelled.
  if (sub === "push" && !clean.includes("--force") && clean.slice(2).some((a) => /^\+./.test(a) || /^--force(-with-lease|-if-includes)?(=|$)/.test(a) || /^-[a-zA-Z]*f/.test(a))) {
    program.extra = [...(program.extra ?? []), `${program.text} --force`];
  }
  return program;
}

function interpreter(argv, name, ctx, io) {
  const flags = INLINE_CODE[name];
  const rest = argv.slice(1);
  const at = rest.findIndex((a) => flags.includes(a) || flags.some((f) => f.length === 2 && a.startsWith(f) && a.length > 2 && !a.startsWith("--")));
  if (at !== -1) {
    const code = rest[at].length > 2 && !rest[at].startsWith("--") && flags.includes(rest[at].slice(0, 2)) ? rest[at].slice(2) : rest[at + 1] ?? "";
    // Arbitrary code has no grammar naming what it writes: everything it names is taken as written.
    return record(ctx, argv, { ...io, reads: [...io.reads, ...pathsInCode(code)], writes: [...io.writes, ...pathsInCode(code)] }, { extra: [code] });
  }
  const script = rest.find((a) => !a.startsWith("-"));
  if (!script) {
    if (io.stdin != null) return record(ctx, argv, { ...io, writes: [...io.writes, ...pathsInCode(io.stdin)] }, { extra: [io.stdin] });
    if (io.fedByPipe) ctx.opaque.push(`it pipes something into ${name}`);
    return record(ctx, argv, io);
  }
  const text = name === "node" || name === "bun" || name === "deno" || name.startsWith("python") || name === "perl" || name === "ruby" || name === "php" ? scriptFile(ctx, script) : null;
  return record(ctx, argv, { ...io, reads: [...io.reads, ...operands(argv)] }, { extra: text ? [text] : [] });
}

function packageRunner(argv, name, ctx, depth, io) {
  const rest = skipOptions(argv.slice(1), ["--prefix", "-C", "--dir", "--filter", "-F", "--cwd", "-w", "--workspace"]);
  const verb = rest[0] ?? "";
  let script = null;
  if (verb === "run" || verb === "run-script" || verb === "rum" || verb === "urn") script = rest.find((a, i) => i > 0 && !a.startsWith("-"));
  else if (["test", "t", "start", "stop", "restart"].includes(verb)) script = verb === "t" ? "test" : verb;
  else if (verb && name !== "npm" && !PACKAGE_BUILTINS.has(verb)) script = verb;
  const program = record(ctx, argv, io);
  if ((verb === "exec" || verb === "dlx" || verb === "x") && rest.length > 1) {
    unwrap(skipOptions(rest.slice(1), ["-c", "--call", "-p", "--package"]), ctx, depth + 1, { writes: [], reads: [], stdin: null, fedByPipe: false });
    return program;
  }
  if (!script) return program;
  const text = ctx.readFile(join(ctx.cwd, "package.json"));
  let scripts = {};
  try { scripts = JSON.parse(text ?? "{}").scripts ?? {}; } catch { /* not JSON */ }
  const found = [`pre${script}`, script, `post${script}`].filter((s) => typeof scripts[s] === "string");
  for (const s of found) readScript(scripts[s], ctx, depth + 1, null);
  return program;
}

// ---------------------------------------------------------------------------
// Paths: what a file rule names, and whether a call touches it.
// ---------------------------------------------------------------------------

export function resolvePath(path, cwd, env = process.env) {
  let p = String(path ?? "");
  const home = env.HOME || env.USERPROFILE || homedir();
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = home + p.slice(1);
  p = p.replace(/\$\{?(HOME|USERPROFILE)\}?/g, home);
  if (process.platform === "win32") p = p.replace(/\//g, "\\");
  return resolve(cwd || process.cwd(), p);
}

/** A glob as a regular expression: `**` any depth, `*` and `?` within one folder. */
export function globRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, process.platform === "win32" || process.platform === "darwin" ? "i" : "");
}

const slash = (p) => String(p).replace(/\\/g, "/");

/** A rule's globs, compiled. `~/` is the home folder, `/` the root; anything else is inside the project. */
export function compileGlobs(globs, env = process.env) {
  const home = slash(env.HOME || env.USERPROFILE || homedir());
  return (globs ?? []).map((g) => {
    let glob = slash(g);
    if (glob.startsWith("~/")) glob = home + glob.slice(1);
    const absolute = glob.startsWith("/") || /^[A-Za-z]:\//.test(glob);
    const anywhere = !absolute && !glob.includes("/");
    const stat = glob.split(/[*?]/)[0];
    return { glob, absolute, anywhere, re: globRegex(glob), any: anywhere ? globRegex(`**/${glob}`) : null, prefix: stat };
  });
}

/** Whether a path is one of the globs; with `parents`, also a folder that holds what a glob names. */
export function pathMatches(compiled, abs, root, parents = false) {
  const a = slash(abs);
  const rel = slash(relative(root, abs));
  const inside = rel && !rel.startsWith("../") && rel !== ".." && !/^[A-Za-z]:/.test(rel);
  return compiled.some((g) => {
    if (g.absolute) return g.re.test(a) || (parents && g.prefix.startsWith(`${a}/`));
    if (g.anywhere) return g.re.test(a.split("/").pop()) || (inside && g.any.test(rel));
    if (!inside) return false;
    return g.re.test(rel) || (parents && g.prefix.startsWith(`${rel}/`));
  });
}

/**
 * A shell or file call with what it touches, read: the programs a command
 * runs, and every path it or a file tool reads and writes, resolved.
 */
export function enrich(call, env = process.env, options = {}) {
  if (!call || call.kind === "mcp" || call.texts) return call;
  const cwd = call.cwd || process.cwd();
  if (call.kind === "file") {
    const abs = call.paths.map((p) => resolvePath(p, cwd, env));
    return { ...call, root: env.CLAUDE_PROJECT_DIR || cwd, texts: [call.command], writes: call.access === "write" ? abs : [], reads: abs, deletes: [], opaque: [] };
  }
  const read = readShell(call.command, { cwd, env, readFile: options.readFile });
  return {
    ...call,
    root: env.CLAUDE_PROJECT_DIR || cwd,
    texts: read.texts,
    writes: read.writes.map((w) => resolvePath(w.path, w.cwd, env)),
    reads: read.reads.map((r) => resolvePath(r.path, r.cwd, env)),
    deletes: read.deletes.map((d) => resolvePath(d.path, d.cwd, env)),
    opaque: read.opaque,
  };
}

function pathRule(rule, call) {
  if (!call.writes) return null;
  const candidates = rule.access === "read" ? [...call.reads, ...call.writes] : call.writes;
  const named = candidates.find((p) => pathMatches(rule.globs, p, call.root) && !(rule.exceptGlobs && pathMatches(rule.exceptGlobs, p, call.root)));
  return named ?? (call.deletes ?? []).find((p) => pathMatches(rule.globs, p, call.root, true)) ?? null;
}

/**
 * The first rule that names this call, or null when none does. A shell rule
 * is matched against the command as typed and against each program it runs;
 * the program that matched is kept as `matched` for the person deciding.
 */
export function match(rules, call) {
  if (!call) return null;
  for (const rule of rules) {
    if (call.kind === "mcp") {
      if (rule.toolPattern?.test(call.name)) return rule;
      continue;
    }
    if (rule.globs) {
      const path = pathRule(rule, call);
      if (path) return { ...rule, matched: path, path };
      continue;
    }
    if (call.kind !== "shell") continue;
    if (rule.pattern) {
      const text = (call.texts ?? [call.command]).find((t) => rule.pattern.test(t));
      if (text != null) return text === call.command ? rule : { ...rule, matched: text };
    }
    if (rule.unreadable && call.opaque?.length) return { ...rule, matched: call.opaque.join("; ") };
  }
  return null;
}

/**
 * The files no agent changes on its own: this hook, its rules, and the
 * settings files that wire hooks into each agent. Checked before any rule in
 * rules.json, so editing that file cannot remove it. `DELIVERD_HOOK_PROTECT=off`
 * turns it off, for a person working on the hook itself.
 */
export function protectRule(env = process.env, here = HERE) {
  if (String(env.DELIVERD_HOOK_PROTECT ?? "").toLowerCase() === "off") return null;
  const rulesPath = env.DELIVERD_HOOK_RULES ? resolve(env.DELIVERD_HOOK_RULES) : join(here, "rules.json");
  return compileRule(
    {
      action: "coding_agent.hook_change",
      name: "Change the Deliverd hook or the agent's hook settings",
      access: "write",
      paths: [
        `${slash(here)}/**`,
        slash(rulesPath),
        ".claude/settings.json", ".claude/settings.local.json", "~/.claude/settings.json", "~/.claude/settings.local.json",
        ".codex/hooks.json", ".codex/config.toml", "~/.codex/hooks.json", "~/.codex/config.toml",
        ".cursor/hooks.json", "~/.cursor/hooks.json",
        ".agents/hooks.json", "~/.gemini/config/hooks.json", "~/.gemini/settings.json",
      ],
      builtin: true,
    },
    env
  );
}

const digest = (text) => createHash("sha256").update(text).digest("hex");

export function repository(env, cwd) {
  return (env.DELIVERD_REPOSITORY || env.GITHUB_REPOSITORY || basename(cwd || process.cwd()) || "unknown").slice(0, 200);
}

/**
 * The unit of work, so a retry finds the decision rather than raising a second
 * one: this agent, this session, this exact call, and how many times it has
 * already been made with a permission.
 */
export function externalId(agent, sessionId, rule, command, uses) {
  const session = sessionId ? digest(sessionId).slice(0, 16) : "nosession";
  return `${agent}:${session}:${digest(`${rule.action}\n${command}`).slice(0, 24)}:${uses}`;
}

const LABEL = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", antigravity: "Antigravity", "mcp-gate": "An agent, through the Deliverd MCP gate," };

/** The gate request. `input` is exactly the registered schema: unknown fields are refused. */
export function gateBody(agent, call, rule, env, uses, extra = {}) {
  const repo = repository(env, call.cwd);
  const what =
    call.kind === "mcp" ? `call the MCP tool ${call.name}` : call.kind === "file" ? `${call.access === "write" ? "change" : "read"} a file` : `run this ${call.tool} command`;
  const shown = rule.path ? displayPath(rule.path, call.root) : null;
  const runs = rule.matched && !rule.path && rule.matched !== call.command ? ` (${rule.unreadable ? "Deliverd could not read all of it: " : "it runs: "}${clip(rule.matched, 300)})` : "";
  const input = {
    agent,
    tool: call.tool,
    command: call.command.slice(0, 4000),
    repository: repo,
    hookVersion: HOOK_VERSION,
    ...(extra.rulesHash ? { rulesHash: extra.rulesHash } : {}),
    ...(typeof extra.interactive === "boolean" ? { interactive: extra.interactive } : {}),
    ...(extra.ci ? { ci: true } : {}),
    ...(shown ? { path: shown.slice(0, 1000), access: call.access ?? (call.writes?.includes(rule.path) ? "write" : "read") } : {}),
  };
  return {
    actionId: rule.action,
    externalId: externalId(agent, call.sessionId, rule, call.command, uses),
    input,
    description: `${LABEL[agent] ?? agent} wants to ${what} in ${repo}: ${clip(shown && call.kind === "shell" ? `${call.command} (touches ${shown})` : call.command, 300)}${runs}`.slice(0, 1000),
    ...(env.DELIVERD_ENVIRONMENT ? { environment: env.DELIVERD_ENVIRONMENT.slice(0, 60) } : {}),
    metadata: { source: `${agent}-hook`, sessionId: call.sessionId || undefined },
  };
}

function displayPath(abs, root) {
  const rel = slash(relative(root || process.cwd(), abs));
  return rel && !rel.startsWith("..") && !/^[A-Za-z]:/.test(rel) ? rel : slash(abs);
}

/**
 * Whether a person is at the keyboard. `DELIVERD_HOOK_INTERACTIVE=true|false`
 * says so outright. Otherwise a CI runner is unattended, and on Linux and
 * macOS the agent's own command line says: `claude -p`, `codex exec`,
 * `cursor-agent -p` and the SDK's stream-json runs are headless; the same
 * CLIs without those are interactive. Unknown (Windows, an agent not found)
 * is left out, so a rule can tell unattended apart from unknown.
 */
export function sessionMode(env = process.env, options = {}) {
  const ci = !!(env.CI || env.GITHUB_ACTIONS || env.TF_BUILD || env.GITLAB_CI || env.BUILDKITE || env.JENKINS_URL || env.CIRCLECI);
  const told = String(env.DELIVERD_HOOK_INTERACTIVE ?? "").toLowerCase();
  if (told === "true" || told === "false") return { interactive: told === "true", ci };
  const chain = options.ancestors ?? ancestors();
  for (const argv of chain) {
    const agent = argv.slice(0, 2).some((a) => ["claude", "codex", "cursor-agent", "agy", "antigravity", "gemini"].includes(progName(a)) || /claude-code|@openai[\\/]codex/.test(a));
    if (!agent) continue;
    const headless = argv.some((a) => a === "-p" || a === "--print" || a === "exec" || a === "--headless" || a === "stream-json" || a === "--input-format" || a === "--output-format");
    return { interactive: !headless && !ci, ci };
  }
  return ci ? { interactive: false, ci } : { ci };
}

/** The command lines of this process's parents, nearest first. Empty where they cannot be read. */
function ancestors() {
  const out = [];
  try {
    if (process.platform === "linux") {
      let pid = process.ppid;
      for (let i = 0; i < 8 && pid > 1; i++) {
        const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
        out.push(argv);
        pid = Number(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)\s+\S+\s+/, "").split(" ")[0]);
      }
    } else if (process.platform === "darwin") {
      const table = new Map(
        execFileSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 2000 })
          .split("\n")
          .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
          .filter(Boolean)
          .map((m) => [Number(m[1]), { ppid: Number(m[2]), argv: m[3].split(/\s+/) }])
      );
      let pid = process.ppid;
      for (let i = 0; i < 8 && pid > 1 && table.has(pid); i++) {
        out.push(table.get(pid).argv);
        pid = table.get(pid).ppid;
      }
    }
  } catch {
    // Unknown, not unattended.
  }
  return out;
}

/** What to tell the agent, from the gate's answer. Only `canExecute` lets the call through. */
export function verdict(gate, rule) {
  if (gate.canExecute === true) return { allow: true, gateId: gate.id };
  const why = {
    pending: `needs a person's approval, and Deliverd has asked for it${gate.approvalUrl ? ` at ${gate.approvalUrl}` : ""}. Stop here and tell the user. Once it is approved, make exactly the same call again`,
    denied: `is refused by your organisation's policy${gate.reason ? `: ${gate.reason}` : ""}`,
    rejected: "was rejected by the person who decided",
    changes_requested: "was sent back by the person who decided. Change it, then try again",
    expired: "was not decided in time. Try again to ask again",
    cancelled: "was withdrawn",
    revoked: "had its permission taken back",
    used: "has already been done once with its permission",
  }[gate.status] ?? `was not allowed (${gate.status})`;
  return { allow: false, reason: `Deliverd: ${rule.name ?? rule.action} ${why}. Do not look for another way to do the same thing.` };
}

export function stateFile(env, agent, sessionId) {
  const dir = env.DELIVERD_HOOK_STATE || join(tmpdir(), "deliverd-agent-hook");
  return join(dir, `${agent}-${sessionId ? digest(sessionId).slice(0, 16) : "nosession"}.json`);
}
function readState(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { uses: {}, granted: {} };
  }
}
function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state));
}

export async function api(env, method, path, body, fetchImpl = fetch) {
  const base = (env.DELIVERD_URL || HOSTED).replace(/\/+$/, "");
  const response = await fetchImpl(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.DELIVERD_API_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error?.message ?? json.message ?? `HTTP ${response.status}`);
  return json;
}

/**
 * How long to wait for a person: `DELIVERD_HOOK_WAIT_SECONDS`, never for
 * Cursor, never past the cap. Antigravity gives a hook 30 seconds unless its
 * `timeout` says more, so raise that too when you set this for Antigravity.
 */
export function waitSeconds(agent, env) {
  if (agent === "cursor") return 0;
  const n = Number(env.DELIVERD_HOOK_WAIT_SECONDS ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_WAIT_SECONDS) : 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Before the call. Returns the decision rather than exiting, so it can be
 * tested. Fails closed: a call a rule names does not go ahead unless Deliverd
 * said yes, whether the key is missing, the network is down or the action is
 * not registered.
 */
export async function pre(agent, event, env, rules, options = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const call = enrich(readCall(agent, event), env, options);
  if (!call) return { allow: true, checked: false };
  const protect = options.protect !== undefined ? options.protect : protectRule(env);
  const rule = match(protect ? [protect, ...rules] : rules, call);
  if (!rule) return { allow: true, checked: false };
  if (!env.DELIVERD_API_KEY) {
    return { allow: false, reason: `Deliverd: ${rule.name ?? rule.action} must be checked first, and DELIVERD_API_KEY is not set for this agent.` };
  }

  const path = stateFile(env, agent, call.sessionId);
  const state = readState(path);
  const key = digest(`${rule.action}\n${call.command}`);
  const uses = state.uses[key] ?? 0;
  let gate;
  try {
    const mode = options.mode ?? sessionMode(env);
    gate = await api(env, "POST", "/gates", gateBody(agent, call, rule, env, uses, { rulesHash: rules.hash, ...mode }), fetchImpl);
    const until = Date.now() + waitSeconds(agent, env) * 1000;
    while (gate.status === "pending" && Date.now() < until) {
      await (options.sleep ?? sleep)(Math.min(3000, Math.max(0, until - Date.now())));
      gate = await api(env, "GET", `/gates/${gate.id}`, undefined, fetchImpl);
    }
  } catch (error) {
    return { allow: false, reason: `Deliverd: could not check ${rule.name ?? rule.action}, so it does not go ahead (${error.message}).` };
  }
  const decision = verdict(gate, rule);
  if (!decision.allow) return decision;

  if (agent === "cursor") {
    // Cursor sends nothing after a call, so the use is claimed here, as
    // started: the record says it was let through, and does not claim to
    // know how it ended.
    state.uses[key] = uses + 1;
    writeState(path, state);
    await api(
      env,
      "POST",
      `/gates/${gate.id}/execution`,
      { phase: "started", executedAt: new Date().toISOString(), detail: "Cursor reports no outcome after a call; recorded when it was let through." },
      fetchImpl
    ).catch(() => {});
    return { ...decision, checked: true };
  }
  // Kept by the exact call, so the outcome finds its permission without reading the command again.
  state.granted[digest(call.command)] = { gateId: gate.id, key };
  writeState(path, state);
  return { ...decision, checked: true };
}

/** Whether the tool said it failed. Claude Code and Codex shape a response differently per tool. */
export function failed(result) {
  if (!result || typeof result !== "object") return false;
  return result.is_error === true || (typeof result.error === "string" && result.error !== "") || result.isError === true || result.interrupted === true || (typeof result.exit_code === "number" && result.exit_code !== 0);
}

/**
 * After the call (Claude Code, Codex and Antigravity). Reports it against the permission it
 * used, so the record says what happened and the permission is spent. Never
 * refuses anything: the call has already happened.
 */
export async function post(agent, event, env, rules, options = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const call = readCall(agent, event);
  if (!call || !env.DELIVERD_API_KEY) return;
  const path = stateFile(env, agent, call.sessionId);
  const state = readState(path);
  const grant = state.granted[digest(call.command)];
  if (!grant) return;
  const { gateId, key } = grant;

  delete state.granted[digest(call.command)];
  state.uses[key] = (state.uses[key] ?? 0) + 1;
  writeState(path, state);
  const bad = failed(call.result);
  await api(
    env,
    "POST",
    `/gates/${gateId}/execution`,
    {
      phase: bad ? "failed" : "completed",
      executedAt: new Date().toISOString(),
      result: { agent, tool: call.tool, outcome: bad ? "failed" : "success" },
    },
    fetchImpl
  ).catch(() => {});
}

/**
 * What the hook writes, and how it exits, to refuse. Each agent reads a
 * refusal its own way; allowing writes nothing, so the agent's own prompts
 * still apply.
 */
export function refusal(agent, event, reason) {
  if (agent === "cursor") {
    return { stdout: JSON.stringify({ continue: true, permission: "deny", userMessage: reason, agentMessage: reason }), exitCode: 0 };
  }
  if (agent === "antigravity") {
    // "deny" hard-blocks the call; the reason is what the agent reads.
    return { stdout: JSON.stringify({ decision: "deny", reason }), exitCode: 0 };
  }
  if (agent === "claude") {
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
      }),
      exitCode: 0,
    };
  }
  // Codex: exit 2 with the reason on stderr is the refusal it documents for every tool.
  return { stderr: reason, exitCode: 2 };
}

/**
 * The environment, with the agent key read from a file when it is not set:
 * `DELIVERD_API_KEY_FILE`, or `agent-key` beside this file. A fleet install
 * (integrations/fleet-rollout) puts the key there, readable by the people on
 * the machine, because a device manager can place a file but not set a
 * variable in every agent's environment.
 */
export function withKeyFile(env, here = HERE) {
  if (env.DELIVERD_API_KEY) return env;
  const file = env.DELIVERD_API_KEY_FILE || join(here, "agent-key");
  try {
    const key = readFileSync(file, "utf8").trim();
    return key ? { ...env, DELIVERD_API_KEY: key } : env;
  } catch {
    return env;
  }
}

async function main() {
  const [agent, phase] = process.argv.slice(2);
  if (!AGENTS.includes(agent)) throw new Error(`The first argument is the agent: ${AGENTS.join(", ")}.`);
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const event = text.trim() ? JSON.parse(text) : {};
  const env = withKeyFile(process.env);
  const rulesPath = env.DELIVERD_HOOK_RULES || join(HERE, "rules.json");
  const rules = existsSync(rulesPath) ? loadRules(readFileSync(rulesPath, "utf8")) : [];

  if (phase === "post") {
    await post(agent, event, env, rules);
    // Antigravity reads an object back from every PostToolUse hook.
    if (agent === "antigravity") process.stdout.write("{}\n");
    return;
  }
  const decision = await pre(agent, event, env, rules);
  if (decision.allow) {
    // Cursor waits for an answer on stdout; continuing without a permission
    // leaves its own prompt in charge.
    if (agent === "cursor") process.stdout.write(JSON.stringify({ continue: true }) + "\n");
    // Antigravity requires a decision; "allow" hands the call on to its own
    // permission rules, so its prompts still apply.
    if (agent === "antigravity") process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  const out = refusal(agent, event, decision.reason);
  if (out.stdout) process.stdout.write(out.stdout + "\n");
  if (out.stderr) process.stderr.write(out.stderr + "\n");
  process.exitCode = out.exitCode;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    // A hook that crashes before deciding refuses, rather than letting through
    // a call it never looked at. After the call there is nothing to refuse.
    const [agent, phase] = process.argv.slice(2);
    const reason = `Deliverd hook failed: ${error.message}`;
    if (phase === "post") {
      process.stderr.write(reason + "\n");
      if (agent === "antigravity") process.stdout.write("{}\n");
      return;
    }
    const out = refusal(AGENTS.includes(agent) ? agent : "codex", {}, reason);
    if (out.stdout) process.stdout.write(out.stdout + "\n");
    process.stderr.write(reason + "\n");
    process.exitCode = out.exitCode || 2;
  });
}

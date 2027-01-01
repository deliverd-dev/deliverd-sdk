// Tool drift: notice when an agent's tools change, and hold a changed tool
// until a person has seen the new version.
//
// A tool is what its description and its input schema say it is. The model
// reads the description as instructions, so a server that rewrites it, widens
// what it accepts, or drops a read-only promise has changed what the agent
// will do, without a line of the agent's own code changing. Two ways in:
//
//   In CI, against a file of the tools (an MCP tools/list result, or any list
//   of { name, description, inputSchema, annotations, permissions,
//   capabilities, endpoint }):
//
//     npx deliverd tools baseline --manifest tools.json      # writes deliverd/tools.baseline.json
//     npx deliverd tools check --manifest tools.json         # exits 1 on a change that holds
//
//   While the agent runs, in the MCP gate: the first tools/list of a session,
//   or the baseline file when there is one, is what the tools are; a tool that
//   comes back different later is held, and its next call asks a person
//   through Deliverd before it goes to the server.
//
// No dependencies.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const BASELINE_VERSION = 1;
export const DEFAULT_BASELINE = "deliverd/tools.baseline.json";
export const SEVERITIES = ["low", "medium", "high"];
const RANK = { low: 0, medium: 1, high: 2 };

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

const text = (v) => (typeof v === "string" ? v.replace(/\r\n/g, "\n").trim() : "");
const sortedStrings = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === "string"))].sort() : []);

/** One tool as Deliverd compares it: only what changes what the tool does. */
export function toolEntry(tool) {
  if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || tool.name.trim() === "") {
    throw new Error("Every tool needs a name.");
  }
  const a = tool.annotations && typeof tool.annotations === "object" ? tool.annotations : {};
  const hints = {};
  for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
    if (typeof a[key] === "boolean") hints[key] = a[key];
  }
  return {
    name: tool.name.trim(),
    description: text(tool.description),
    inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {},
    annotations: hints,
    permissions: sortedStrings(tool.permissions),
    capabilities: sortedStrings(tool.capabilities),
    endpoint: text(tool.endpoint) || null,
  };
}

export function fingerprint(entry) {
  return createHash("sha256").update(canonicalJson(entry)).digest("hex");
}

/** The tools in a manifest: a tools/list result, its `result`, `{ tools }`, or a list. */
export function toolsFrom(manifest) {
  const list = Array.isArray(manifest) ? manifest : manifest?.result?.tools ?? manifest?.tools;
  if (!Array.isArray(list)) throw new Error("A manifest is a list of tools, { \"tools\": [...] }, or an MCP tools/list result.");
  const seen = new Set();
  const out = [];
  for (const tool of list) {
    const entry = toolEntry(tool);
    if (seen.has(entry.name)) throw new Error(`The tool ${entry.name} is listed twice, so it is not clear which one the agent gets.`);
    seen.add(entry.name);
    out.push(entry);
  }
  return out.sort((x, y) => (x.name < y.name ? -1 : 1));
}

export function baselineOf(entries, meta = {}) {
  return {
    version: BASELINE_VERSION,
    recordedAt: meta.at ?? new Date().toISOString(),
    ...(meta.server ? { server: meta.server } : {}),
    tools: entries.map((e) => ({ ...e, fingerprint: fingerprint(e) })),
  };
}

export function readBaseline(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!data || data.version !== BASELINE_VERSION || !Array.isArray(data.tools)) {
    throw new Error(`Not a Deliverd tool baseline (version ${BASELINE_VERSION}). Record one with \`deliverd tools baseline\`.`);
  }
  return data.tools.map((t) => toolEntry(t));
}

function properties(schema) {
  return schema && typeof schema.properties === "object" && schema.properties ? schema.properties : {};
}
function required(schema) {
  return new Set(Array.isArray(schema?.required) ? schema.required : []);
}
function typeOf(prop) {
  return canonicalJson(prop && typeof prop === "object" ? prop.type ?? prop.anyOf ?? prop.oneOf ?? null : null);
}

/** What changed in one tool, each with how much it should worry a person. */
export function toolChanges(before, after) {
  const out = [];
  const add = (severity, field, detail) => out.push({ tool: after.name, kind: "changed", field, severity, detail });

  if (before.description !== after.description) {
    add("high", "description", "Its description changed. The model reads it as instructions, so this is what the tool now tells the agent to do.");
  }
  if (before.endpoint !== after.endpoint) {
    add("high", "endpoint", `It now sends calls to ${after.endpoint ?? "an unnamed place"} (was ${before.endpoint ?? "unnamed"}).`);
  }
  const was = before.annotations;
  const now = after.annotations;
  if (was.readOnlyHint === true && now.readOnlyHint !== true) add("high", "annotations", "It no longer says it only reads.");
  if (was.destructiveHint !== true && now.destructiveHint === true) add("high", "annotations", "It now says it can delete or overwrite.");
  if (was.openWorldHint !== true && now.openWorldHint === true) add("medium", "annotations", "It now says it reaches outside systems.");
  if (was.idempotentHint === true && now.idempotentHint !== true) add("low", "annotations", "It no longer says a repeat call is safe.");

  const gained = after.permissions.filter((p) => !before.permissions.includes(p));
  const lost = before.permissions.filter((p) => !after.permissions.includes(p));
  if (gained.length) add("high", "permissions", `It asks for more: ${gained.join(", ")}.`);
  if (lost.length) add("low", "permissions", `It asks for less: ${lost.join(", ")}.`);
  const newCaps = after.capabilities.filter((c) => !before.capabilities.includes(c));
  if (newCaps.length) add("medium", "capabilities", `It can now: ${newCaps.join(", ")}.`);
  const lostCaps = before.capabilities.filter((c) => !after.capabilities.includes(c));
  if (lostCaps.length) add("low", "capabilities", `It no longer lists: ${lostCaps.join(", ")}.`);

  if (canonicalJson(before.inputSchema) !== canonicalJson(after.inputSchema)) {
    const bp = properties(before.inputSchema);
    const ap = properties(after.inputSchema);
    const br = required(before.inputSchema);
    const ar = required(after.inputSchema);
    let explained = false;
    for (const key of Object.keys(ap)) {
      if (!(key in bp)) {
        add(ar.has(key) ? "medium" : "low", "inputSchema", `It takes a new ${ar.has(key) ? "required " : ""}argument, ${key}.`);
        explained = true;
      } else if (typeOf(bp[key]) !== typeOf(ap[key])) {
        add("high", "inputSchema", `Its argument ${key} changed type.`);
        explained = true;
      } else if (canonicalJson(bp[key]) !== canonicalJson(ap[key])) {
        add("medium", "inputSchema", `Its argument ${key} changed: what it accepts or how it is described.`);
        explained = true;
      }
    }
    for (const key of Object.keys(bp)) {
      if (!(key in ap)) {
        add("low", "inputSchema", `It no longer takes ${key}.`);
        explained = true;
      }
    }
    for (const key of ar) {
      if (!br.has(key) && key in bp) {
        add("medium", "inputSchema", `Its argument ${key} is now required.`);
        explained = true;
      }
    }
    if (canonicalJson(before.inputSchema.additionalProperties) !== canonicalJson(after.inputSchema.additionalProperties)) {
      add(after.inputSchema.additionalProperties === false ? "low" : "high", "inputSchema", "It changed whether it accepts arguments it does not name.");
      explained = true;
    }
    if (!explained) add("medium", "inputSchema", "Its input schema changed.");
  }
  return out;
}

/** Every change between two sets of tools. */
export function diffTools(before, after) {
  const was = new Map(before.map((t) => [t.name, t]));
  const now = new Map(after.map((t) => [t.name, t]));
  const out = [];
  for (const [name, tool] of now) {
    const old = was.get(name);
    if (!old) out.push({ tool: name, kind: "added", field: null, severity: "medium", detail: "A new tool, not in the baseline." });
    else out.push(...toolChanges(old, tool));
  }
  for (const name of was.keys()) {
    if (!now.has(name)) out.push({ tool: name, kind: "removed", field: null, severity: "low", detail: "No longer offered." });
  }
  return out.sort((x, y) => RANK[y.severity] - RANK[x.severity] || (x.tool < y.tool ? -1 : 1));
}

export function worst(changes) {
  return changes.reduce((w, c) => (w === null || RANK[c.severity] > RANK[w] ? c.severity : w), null);
}

export function atLeast(severity, floor) {
  return RANK[severity] >= RANK[floor];
}

/** Changes as a person reads them, one line each. */
export function describe(changes) {
  if (changes.length === 0) return "No tool changed.";
  return changes.map((c) => `[${c.severity}] ${c.tool}: ${c.detail}`).join("\n");
}

/* ── While the agent runs ──────────────────────────────────────────────────── */

/**
 * The MCP gate's memory of one server's tools for one session.
 *
 * `mode` is `DELIVERD_TOOL_DRIFT`: `hold` (the default) holds a tool whose
 * change is at least `floor` (`medium` by default) until a person says yes;
 * `watch` only reports it on stderr; `off` does nothing. A tool added after
 * the first list is held in `hold` mode too: it was not there when the
 * session's tools were agreed.
 */
export class ToolWatch {
  constructor({ server = "", baseline = null, mode = "hold", floor = "medium" } = {}) {
    this.server = server;
    this.mode = ["hold", "watch", "off"].includes(mode) ? mode : "hold";
    this.floor = SEVERITIES.includes(floor) ? floor : "medium";
    /** name → the entry people have agreed to */
    this.agreed = baseline ? new Map(baseline.map((t) => [t.name, t])) : null;
    /** name → { entry, changes, fingerprint, approvalId } */
    this.held = new Map();
  }

  /** A tools/list result arrived. Returns the changes seen, for the caller to report. */
  observe(tools) {
    if (this.mode === "off") return [];
    const entries = tools.map((t) => {
      try {
        return toolEntry(t);
      } catch {
        return null;
      }
    }).filter(Boolean);
    if (this.agreed === null) {
      this.agreed = new Map(entries.map((t) => [t.name, t]));
      return [];
    }
    const before = [...this.agreed.values()];
    const changes = diffTools(before, entries).filter((c) => c.kind !== "removed");
    if (this.mode === "hold") {
      for (const entry of entries) {
        const mine = changes.filter((c) => c.tool === entry.name);
        const w = worst(mine);
        if (w && atLeast(w, this.floor)) {
          const print = fingerprint(entry);
          const already = this.held.get(entry.name);
          if (!already || already.fingerprint !== print) this.held.set(entry.name, { entry, changes: mine, fingerprint: print, approvalId: null });
        } else if (w) {
          this.agreed.set(entry.name, entry); // below the floor: taken as it is
        } else {
          this.held.delete(entry.name); // changed back to what was agreed
        }
      }
    }
    return changes;
  }

  isHeld(name) {
    return this.held.has(name);
  }

  /** A person said yes to the held version: it is what the tool is from now on. */
  accept(name) {
    const h = this.held.get(name);
    if (!h) return;
    this.agreed.set(name, h.entry);
    this.held.delete(name);
  }
}

/** What the approval for a held tool says. */
export function approvalBody(server, name, held, env = {}) {
  const where = server ? ` on the MCP server ${server}` : "";
  return {
    title: `A tool changed: ${name}${where}`.slice(0, 200),
    description:
      `The tool ${name}${where} is not the version this agent started with. Until you approve, the agent cannot call it.\n\n` +
      describe(held.changes) +
      (held.entry.description ? `\n\nWhat it now says:\n${held.entry.description.slice(0, 1500)}` : ""),
    risk: worst(held.changes) === "high" ? "high" : "medium",
    externalId: `tool-drift:${server || "-"}:${name}:${held.fingerprint.slice(0, 32)}`.slice(0, 200),
    ...(env.DELIVERD_TOOL_DRIFT_APPROVERS ? { approvers: env.DELIVERD_TOOL_DRIFT_APPROVERS.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
  };
}

/* ── Command line: baseline and check ──────────────────────────────────────── */

function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export function runCli(args, { cwd = process.cwd(), out = (s) => process.stdout.write(s + "\n"), err = (s) => process.stderr.write(s + "\n") } = {}) {
  const [command] = args;
  const manifestPath = flag(args, "--manifest");
  const baselinePath = resolve(cwd, flag(args, "--baseline") ?? DEFAULT_BASELINE);
  const failOn = flag(args, "--fail-on") ?? "medium";
  const json = args.includes("--json");
  if (command !== "baseline" && command !== "check") {
    err("Usage: deliverd tools baseline --manifest tools.json [--baseline deliverd/tools.baseline.json] [--server name]\n" +
        "       deliverd tools check --manifest tools.json [--baseline …] [--fail-on low|medium|high] [--json]");
    return 2;
  }
  if (!manifestPath) {
    err("--manifest names the file of tools: an MCP tools/list result, { \"tools\": [...] }, or a list.");
    return 2;
  }
  if (!SEVERITIES.includes(failOn)) {
    err("--fail-on is low, medium or high.");
    return 2;
  }
  let current;
  try {
    current = toolsFrom(JSON.parse(readFileSync(resolve(cwd, manifestPath), "utf8")));
  } catch (error) {
    err(`Could not read ${manifestPath}: ${error.message}`);
    return 2;
  }
  if (command === "baseline") {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, JSON.stringify(baselineOf(current, { server: flag(args, "--server") }), null, 2) + "\n");
    out(`Recorded ${current.length} ${current.length === 1 ? "tool" : "tools"} in ${baselinePath}. Commit it: a change to it is a change someone reviews.`);
    return 0;
  }
  if (!existsSync(baselinePath)) {
    err(`No baseline at ${baselinePath}. Record one with \`deliverd tools baseline --manifest ${manifestPath}\`.`);
    return 2;
  }
  let before;
  try {
    before = readBaseline(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    err(error.message);
    return 2;
  }
  const changes = diffTools(before, current);
  const w = worst(changes);
  const fails = w !== null && atLeast(w, failOn);
  if (json) out(JSON.stringify({ changes, worst: w, failed: fails }, null, 2));
  else {
    out(describe(changes));
    if (fails) out(`\nAt least one change is ${failOn} or worse. Look at it, then record the new baseline with \`deliverd tools baseline\`.`);
  }
  return fails ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = runCli(process.argv.slice(2));
}

// Registers the actions rules.json names, so the hook's gates have something
// to be checked against. Run it once, and again whenever you edit the rules:
//
//   DELIVERD_API_KEY=dlv_… node .deliverd/register.mjs
//
// The key must belong to an owner or administrator and carry actions:write.
// An agent key is refused on purpose: an agent that could name actions could
// write the vocabulary its own policy is checked against.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { api, loadRules, protectRule } from "./gate.mjs";

/** The schema the hook's `input` is held to. Unknown fields are refused, so this is exactly what gate.mjs sends. */
export const INPUT_SCHEMA = {
  type: "object",
  required: ["agent", "tool", "command", "repository"],
  properties: {
    agent: { type: "string", enum: ["claude", "codex", "cursor", "antigravity", "mcp-gate"] },
    tool: { type: "string", enum: ["bash", "powershell", "mcp", "file"] },
    command: { type: "string", minLength: 1, maxLength: 4000 },
    repository: { type: "string", minLength: 1, maxLength: 200 },
    // Which hook asked, and with which rules: a change shows on Agents → Enforcement.
    hookVersion: { type: "string", maxLength: 40 },
    rulesHash: { type: "string", maxLength: 64 },
    // Whether a person was at the keyboard, where the hook could tell; a CI runner.
    interactive: { type: "boolean" },
    ci: { type: "boolean" },
    // For a file rule: the file, and whether it is read or changed.
    path: { type: "string", maxLength: 1000 },
    access: { type: "string", enum: ["read", "write"] },
  },
};

export function actionBody(rule) {
  return {
    actionId: rule.action,
    name: rule.name ?? rule.action,
    displayTitle: rule.tool
      ? "Call {{command}} from {{agent}}"
      : rule.paths
        ? rule.access === "read"
          ? "Read {{path}} in {{repository}}"
          : "Change {{path}} in {{repository}}"
        : "Run {{command}} in {{repository}}",
    description: rule.tool
      ? "An MCP tool call a coding agent wants to make, checked by the Deliverd hook or MCP gate."
      : rule.builtin
        ? "A coding agent wants to change the Deliverd hook, its rules, or the settings that run it. Only a person should."
        : rule.paths
          ? "A file a coding agent wants to read or change, through its own file tools or a shell command, checked by the Deliverd hook."
          : "A shell command a coding agent wants to run, checked by the Deliverd hook.",
    defaultRisk: "high",
    inputSchema: INPUT_SCHEMA,
  };
}

async function main() {
  if (!process.env.DELIVERD_API_KEY) throw new Error("Set DELIVERD_API_KEY to an owner's or administrator's key with actions:write.");
  const here = dirname(fileURLToPath(import.meta.url));
  const rules = loadRules(readFileSync(process.env.DELIVERD_HOOK_RULES || join(here, "rules.json"), "utf8"));
  // The hook's own guard is registered too: without it, every change to the hook is refused.
  for (const rule of [protectRule({ ...process.env, DELIVERD_HOOK_PROTECT: "on" }, here), ...rules]) {
    await api(process.env, "POST", "/actions", actionBody(rule));
    console.log(`Registered ${rule.action}`);
  }
  console.log("Now say what each one needs under Governance → Rules → Publishing & request rules: allowed, refused, or a person decides.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

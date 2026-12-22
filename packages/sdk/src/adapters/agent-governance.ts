import { createHash } from "node:crypto";
import { DeliverdTimeoutError } from "../errors.js";
import type { Duration } from "../duration.js";
import type { DecisionTokenExpectation, DecisionTokenResult } from "../decision-token.js";
import {
  type Approver,
  type CallDescription,
  DEFAULT_TOOL_EXPIRY,
  gateInput,
  refusalReason,
  structuredInput,
} from "./shared.js";

/**
 * Microsoft's Agent Governance Toolkit, with Deliverd as the person behind
 * `require_approval`.
 *
 * ```ts
 * import { PolicyEngine } from "@microsoft/agentmesh-sdk";
 * import { Deliverd } from "@deliverd/sdk";
 * import { governWithDeliverd } from "@deliverd/sdk/adapters";
 *
 * const deliverd = new Deliverd();
 * const transfer = governWithDeliverd(sendTransfer, {
 *   deliverd,
 *   engine,                      // the toolkit's PolicyEngine, with your policies loaded
 *   agentDid: "did:agentmesh:payments-agent",
 *   action: "payments.transfer",
 *   approverMap: { "finance-leads": "finance" },
 * });
 * await transfer({ amount: 4200, payee: "ACME Ltd" });
 * ```
 *
 * The toolkit decides first, in process, with the organisation's own
 * policies. `allow`, `warn` and `log` run the tool. `deny` refuses it. And
 * `require_approval`, which the toolkit leaves to a callback, files a request
 * in Deliverd that carries the toolkit's rule, policy and an action digest,
 * and waits for a person: from the approval page, the email link, Slack or
 * Teams. Mapped to a registered action with `gateAction`, the call goes to
 * that action's gate instead, and its decision token is checked against the
 * exact input before the tool runs.
 *
 * Shapes follow `PolicyEngine.evaluatePolicy` and `PolicyDecisionResult` in
 * `agent-governance-typescript/src/types.ts` (toolkit 5.0). Nothing from the
 * toolkit is imported.
 */

/** The toolkit's `PolicyDecisionResult`, as far as this adapter reads it. */
export interface ToolkitPolicyDecision {
  allowed: boolean;
  /** `allow` | `deny` | `warn` | `require_approval` | `log` */
  action: string;
  matchedRule?: string;
  policyName?: string;
  reason?: string;
  approvers?: string[];
}

/** The toolkit's `PolicyEngine`, or anything with its `evaluatePolicy`. */
export interface ToolkitPolicyEngine {
  evaluatePolicy(agentDid: string, context: Record<string, unknown>): ToolkitPolicyDecision | Promise<ToolkitPolicyDecision>;
}

/** The client: `approve()`, and `gate()` with `decisionTokens` when `gateAction` is set. */
export interface ToolkitApprover extends Approver {
  decisionTokens?: { verify(token: string | null | undefined, expected: DecisionTokenExpectation): Promise<DecisionTokenResult> };
}

export interface GovernWithDeliverdOptions<I> {
  deliverd: ToolkitApprover;
  /** The toolkit's policy engine. */
  engine: ToolkitPolicyEngine;
  /** The agent's DID, as the toolkit knows it. */
  agentDid: string;
  /** The action name your policies match on, such as `payments.transfer`. */
  action: string;
  /** The context the engine evaluates. Default `{ action, ...input }`. */
  context?: (input: I) => Record<string, unknown>;
  /** Toolkit approver names to Deliverd people, teams or groups. Names not in the map are passed as they are. */
  approverMap?: Record<string, string>;
  /** Who decides when the rule names nobody. The organisation's admins when omitted. */
  approvers?: string[];
  /** A registered Deliverd action: the call goes to its gate, and its decision token is verified. */
  gateAction?: string;
  /** The version of your policy set, recorded on the request. */
  policyVersion?: string;
  /** What the approver reads. A readable default is built from the rule and the input. */
  describe?: (input: I, decision: ToolkitPolicyDecision) => CallDescription;
  expiresIn?: Duration;
  timeout?: Duration;
  flowId?: string;
  metadata?: Record<string, unknown>;
}

/** A call the toolkit or a person did not allow. `reason` is a sentence the model can act on. */
export class ToolkitRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly toolkitAction: string,
    readonly requestId: string | null = null
  ) {
    super(reason);
    this.name = "ToolkitRefusal";
  }
}

export const TOOLKIT_SOURCE = "agent-governance-toolkit";

/** Keys sorted at every depth: the same JSON for the same input, so the digest and the request are stable. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${sortedJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** SHA-256 of the agent, action and input: what the person is approving, and the key a retry finds it by. */
export function toolkitActionDigest(agentDid: string, action: string, input: unknown): string {
  return createHash("sha256").update(sortedJson({ agent: agentDid, action, input })).digest("hex");
}

function describeDefault(action: string, input: unknown, decision: ToolkitPolicyDecision): CallDescription {
  let rendered: string;
  try {
    rendered = JSON.stringify(input, null, 2);
  } catch {
    rendered = String(input);
  }
  if (rendered && rendered.length > 3000) rendered = `${rendered.slice(0, 2999)}…`;
  const rule = decision.matchedRule ? `Rule ${decision.matchedRule}` : "A rule";
  const policy = decision.policyName ? ` in ${decision.policyName}` : "";
  const why = decision.reason ? ` ${decision.reason}` : "";
  return {
    title: `Allow the agent to ${action}`,
    description: `${rule}${policy} asks for a person.${why}${rendered ? `\n\nWith this input:\n\n${rendered}` : ""}`,
    risk: "high",
  };
}

/**
 * The tool, governed: the toolkit's policy first, a person through Deliverd
 * when the policy asks for one. A refusal throws `ToolkitRefusal`.
 */
export function governWithDeliverd<I, R>(tool: (input: I) => R | Promise<R>, options: GovernWithDeliverdOptions<I>): (input: I) => Promise<R> {
  return async (input: I) => {
    const context = options.context ? options.context(input) : { action: options.action, ...(gateInput(input) as object) };
    const decision = await options.engine.evaluatePolicy(options.agentDid, context);
    if (decision.action === "deny" || (!decision.allowed && decision.action !== "require_approval")) {
      const why = decision.reason ? ` ${decision.reason}` : "";
      throw new ToolkitRefusal(`The organisation's policy does not allow ${options.action}.${why} Do not retry it; change course or ask how to proceed.`, decision.action);
    }
    if (decision.action !== "require_approval") return tool(input);
    const outcome = await askDeliverd(input, decision, options);
    return tool(outcome);
  };
}

/** What `require_approval` becomes: a request or a gate in Deliverd, bound to the toolkit's decision. */
async function askDeliverd<I>(input: I, decision: ToolkitPolicyDecision, options: GovernWithDeliverdOptions<I>): Promise<I> {
  const digest = toolkitActionDigest(options.agentDid, options.action, input);
  const externalId = `agt:${digest}`;
  const notRun = `Nobody decided whether to ${options.action} in time, so it was not run. The request is still open in Deliverd; ask again later and the same request is found.`;

  if (options.gateAction) {
    const { gate, decisionTokens } = options.deliverd;
    if (!gate || !decisionTokens) throw new TypeError("`gateAction` needs the client: pass `new Deliverd()`.");
    const body = gateInput(input);
    let answer;
    try {
      answer = await gate.call(options.deliverd, { action: options.gateAction, input: body, externalId, flowId: options.flowId, timeout: options.timeout });
    } catch (err) {
      if (err instanceof DeliverdTimeoutError) throw new ToolkitRefusal(notRun, decision.action, externalId);
      throw err;
    }
    if (answer.status === "pending") throw new ToolkitRefusal(notRun, decision.action, answer.id ?? externalId);
    if (!answer.allowed) {
      const why = answer.reason ? ` ${answer.reason}` : "";
      throw new ToolkitRefusal(`Deliverd did not allow ${options.action}.${why} Do not retry it; change course or ask how to proceed.`, decision.action, answer.id ?? null);
    }
    const runWith = (answer.changes?.length ? answer.input : body) as Record<string, unknown>;
    const checked = await decisionTokens.verify(answer.decisionToken, { action: options.gateAction, input: runWith });
    if (!checked.ok) {
      throw new ToolkitRefusal(`The decision for ${options.action} could not be verified (${checked.reason}), so it was not run.`, decision.action, answer.id ?? null);
    }
    return runWith as I;
  }

  const described = options.describe ? options.describe(input, decision) : describeDefault(options.action, input, decision);
  const named = decision.approvers?.length ? decision.approvers.map((a) => options.approverMap?.[a] ?? a) : options.approvers;
  const structured = structuredInput(input);
  let answer;
  try {
    answer = await options.deliverd.approve({
      ...described,
      approvers: named,
      externalId,
      flowId: options.flowId,
      metadata: {
        ...options.metadata,
        source: TOOLKIT_SOURCE,
        toolkit: {
          actionDigest: digest,
          agentId: options.agentDid,
          operation: options.action,
          rule: decision.matchedRule ?? null,
          policy: decision.policyName ?? null,
          policyVersion: options.policyVersion ?? null,
        },
      },
      ...(structured ? { input: structured } : {}),
      expiresIn: options.expiresIn ?? DEFAULT_TOOL_EXPIRY,
      timeout: options.timeout,
    });
  } catch (err) {
    if (err instanceof DeliverdTimeoutError) throw new ToolkitRefusal(notRun, decision.action, externalId);
    throw err;
  }
  if (!answer.approved) throw new ToolkitRefusal(refusalReason(options.action, answer), decision.action, answer.id ?? null);
  // A correction the approver made is what runs: it is what they agreed to.
  return (answer.changes?.length && answer.input ? answer.input : input) as I;
}

/** The toolkit's audit log, as its `exportAuditLog` or `AuditLogger` writes it. */
export type ToolkitAuditLog = string | Record<string, unknown> | Record<string, unknown>[];

/** Anything with the client's `http.request`. */
export interface ToolkitAuditClient {
  http: { request<T>(options: { method: string; path: string; body?: unknown }): Promise<T> };
}

export interface ToolkitAuditResult {
  batchId: string;
  entries: number;
  stored: number;
  /** Already held: an entry sent again is kept once. */
  duplicates: number;
  skipped: number;
  /** Each entry's hash, recomputed: `matches`, `differs`, `absent`. */
  hashes: Record<string, number>;
  /** Each link to the entry before: `linked`, `broken`, `first`, `absent`. */
  links: Record<string, number>;
  breaks: string[];
  summary: string;
}

/**
 * Send the toolkit's audit log to Deliverd's Records, where its hash chain is
 * checked and each decision sits beside the approval it led to. Entries
 * already sent are skipped, so sending the whole log again is safe.
 */
export async function sendToolkitAudit(deliverd: ToolkitAuditClient, log: ToolkitAuditLog, options: { flowId?: string } = {}): Promise<ToolkitAuditResult> {
  const body = typeof log === "string" ? { content: log } : { entries: Array.isArray(log) ? log : [log] };
  return deliverd.http.request<ToolkitAuditResult>({ method: "POST", path: "/toolkit/events", body: { ...body, ...(options.flowId ? { flowId: options.flowId } : {}) } });
}

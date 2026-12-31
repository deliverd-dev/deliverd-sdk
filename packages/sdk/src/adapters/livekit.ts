import { askAboutCall, needsAsking, type ToolApprovalOptions } from "./shared.js";

/**
 * LiveKit Agents for Node: a person approves what a voice agent does, through
 * Deliverd, while the caller stays on the line.
 *
 * ```ts
 * import { llm } from "@livekit/agents";
 * import { z } from "zod";
 * import { Deliverd } from "@deliverd/sdk";
 * import { withDeliverdApproval } from "@deliverd/sdk/adapters";
 *
 * const deliverd = new Deliverd();
 * const issueRefund = withDeliverdApproval(
 *   llm.tool({
 *     name: "issue_refund",
 *     description: "Refund an order.",
 *     parameters: z.object({ orderId: z.string(), amount: z.number() }),
 *     execute: async ({ orderId, amount }) => refund(orderId, amount),
 *   }),
 *   { deliverd, approvers: ["supervisors"], timeout: "5m", toolError: llm.ToolError },
 * );
 * ```
 *
 * While the request is open the tool calls `ctx.update(holdMessage)`, which
 * hands the conversation back to the model — the agent tells the caller it is
 * being checked and keeps talking — and finishes when the person decides. An
 * approved call runs; anything else does not, and the model is given why: as
 * a `ToolError` when you pass LiveKit's class as `toolError`, which LiveKit
 * hands the model as the tool's error, or else as the tool's result. Each
 * request is keyed by LiveKit's call id (`livekit:<toolCallId>`), and the
 * run's abort signal cancels the wait. An error asking is a refusal.
 *
 * Shapes follow `FunctionTool`, `ToolOptions` (`ctx`, `toolCallId`,
 * `abortSignal`) and `RunContext.update` in `@livekit/agents` 1.x. Nothing
 * from it is imported: the returned tool is the one passed in, with its
 * `execute` wrapped.
 */

/** The parts of LiveKit's `ToolOptions` this adapter reads. */
export interface LiveKitToolOptions {
  ctx?: { update?: (message: string) => unknown };
  toolCallId?: string;
  abortSignal?: AbortSignal;
}

/** A LiveKit function tool, as `llm.tool({...})` returns it. */
export interface LiveKitFunctionTool<Args = any, Result = unknown> {
  name?: string;
  execute: (args: Args, opts: LiveKitToolOptions & Record<string, unknown>) => Promise<Result>;
}

export const LIVEKIT_HOLD_MESSAGE =
  "A person has been asked to approve this and has not answered yet. Tell the caller it is being checked " +
  "and that you will tell them as soon as it is decided. Do not say it is done, and do not call this tool again for it.";

export interface LiveKitApprovalOptions extends ToolApprovalOptions {
  /** The tool's name in the request, for a tool defined without one (`llm.tool` in an object map). */
  name?: string;
  /** What the model is told while a person decides. `null` holds the turn instead. */
  holdMessage?: string | null;
  /** LiveKit's `llm.ToolError`: a refusal is thrown as one. Without it the reason is the tool's result. */
  toolError?: new (message: string) => Error;
}

let unnamed = 0;

export function withDeliverdApproval<T extends LiveKitFunctionTool>(tool: T, options: LiveKitApprovalOptions): T {
  const name = options.name ?? tool.name ?? "a tool";
  const run = tool.execute;
  const refuse = (reason: string): never | string => {
    if (options.toolError) throw new options.toolError(reason);
    return reason;
  };
  const execute = async (args: unknown, opts: LiveKitToolOptions & Record<string, unknown>) => {
    if (!(await needsAsking(options, name, args))) return run(args, opts);
    const holdMessage = options.holdMessage === undefined ? LIVEKIT_HOLD_MESSAGE : options.holdMessage;
    if (holdMessage && typeof opts?.ctx?.update === "function") await opts.ctx.update(holdMessage);
    const externalId = `livekit:${opts?.toolCallId ?? `${name}:${Date.now().toString(36)}:${++unnamed}`}`;
    let outcome;
    try {
      outcome = await askAboutCall(name, args, externalId, options, opts?.abortSignal);
    } catch (err) {
      // A failure to ask is not permission.
      const why = err instanceof Error ? err.message : String(err);
      return refuse(`${name} was not run because approval could not be asked for: ${why} Do not retry it until that is fixed.`);
    }
    if (!outcome.allowed) return refuse(outcome.reason);
    return run(outcome.input ?? args, opts);
  };
  return { ...tool, execute } as T;
}

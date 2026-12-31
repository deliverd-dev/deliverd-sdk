import { describe, expect, it } from "vitest";
import { LIVEKIT_HOLD_MESSAGE, withDeliverdApproval, type Approver } from "./adapters/index.js";
import type { Decision } from "./types.js";

/**
 * LiveKit Agents: a function tool that waits for a person while the caller is
 * told it is being checked. Driven the way LiveKit calls `execute`: the
 * arguments, then `{ ctx, toolCallId, abortSignal }`.
 */

function decision(status: Decision["status"], note: string | null = null): Decision {
  return {
    approved: status === "approved",
    status,
    note,
    decidedBy: "Dana",
    decidedById: "u1",
    decidedAt: "2026-12-31T09:00:00Z",
    id: "apr_1",
    url: "https://app.example.test/approve/apr_1",
    input: null,
    changes: [],
    approval: {},
  } as unknown as Decision;
}

function approver(answer: Decision | Error) {
  const asked: Parameters<Approver["approve"]>[0][] = [];
  const deliverd: Approver = {
    async approve(options) {
      asked.push(options);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { deliverd, asked };
}

class ToolError extends Error {}

const FUNCTION_TOOL = Symbol("function_tool");

function refundTool(ran: unknown[]) {
  return {
    type: "function",
    name: "issue_refund",
    description: "Refund an order.",
    parameters: {},
    [FUNCTION_TOOL]: true,
    execute: async (args: { orderId: string; amount: number }) => {
      ran.push(args.orderId);
      return "refunded";
    },
  };
}

function context() {
  const updates: string[] = [];
  return { updates, opts: { ctx: { update: async (m: string) => void updates.push(m) }, toolCallId: "call_7", abortSignal: new AbortController().signal } };
}

describe("LiveKit Agents' function tools", () => {
  it("runs an approved call, keyed by the call id, after telling the model to hold the caller", async () => {
    const ran: unknown[] = [];
    const { deliverd, asked } = approver(decision("approved"));
    const tool = withDeliverdApproval(refundTool(ran), { deliverd, approvers: ["supervisors"] });
    const { updates, opts } = context();
    expect(await tool.execute({ orderId: "1042", amount: 20 }, opts)).toBe("refunded");
    expect(ran).toEqual(["1042"]);
    expect(asked[0]).toMatchObject({ externalId: "livekit:call_7", approvers: ["supervisors"], input: { orderId: "1042", amount: 20 } });
    expect(updates).toEqual([LIVEKIT_HOLD_MESSAGE]);
    expect(tool[FUNCTION_TOOL]).toBe(true); // LiveKit's own markers survive the wrap
    expect(tool.name).toBe("issue_refund");
  });

  it("never runs a declined call: the reason is thrown as LiveKit's ToolError, or returned", async () => {
    const ran: unknown[] = [];
    const { deliverd } = approver(decision("rejected", "Over the limit"));
    const thrown = withDeliverdApproval(refundTool(ran), { deliverd, toolError: ToolError });
    await expect(thrown.execute({ orderId: "1", amount: 1 }, context().opts)).rejects.toThrow(ToolError);
    const returned = withDeliverdApproval(refundTool(ran), { deliverd });
    expect(await returned.execute({ orderId: "1", amount: 1 }, context().opts)).toContain("Over the limit");
    expect(ran).toEqual([]);
  });

  it("treats a failure to ask as a refusal", async () => {
    const ran: unknown[] = [];
    const { deliverd } = approver(new Error("Deliverd could not be reached."));
    const tool = withDeliverdApproval(refundTool(ran), { deliverd, toolError: ToolError });
    await expect(tool.execute({ orderId: "1", amount: 1 }, context().opts)).rejects.toThrow(/could not be asked for/);
    expect(ran).toEqual([]);
  });

  it("lets a call nobody needs to see through without a word, and holds the turn when told to", async () => {
    const ran: unknown[] = [];
    const { deliverd, asked } = approver(decision("approved"));
    const quiet = withDeliverdApproval(refundTool(ran), { deliverd, when: (_tool, input) => (input as { amount: number }).amount > 100 });
    const { updates, opts } = context();
    await quiet.execute({ orderId: "1", amount: 1 }, opts);
    const held = withDeliverdApproval(refundTool(ran), { deliverd, holdMessage: null });
    await held.execute({ orderId: "2", amount: 1 }, opts);
    expect(updates).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(ran).toEqual(["1", "2"]);
  });
});

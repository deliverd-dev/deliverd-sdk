import { describe, expect, it } from "vitest";
import { generateWithDeliverdInterrupts, resolveGenkitInterrupts, type GenkitResponse, type GenkitResume } from "./adapters/index.js";
import type { Approver } from "./adapters/shared.js";
import type { Decision } from "./types.js";

function decision(status: Decision["status"], extra: Partial<Decision> = {}): Decision {
  return {
    approved: status === "approved",
    status,
    note: null,
    decidedBy: "Dana",
    decidedById: "u1",
    decidedAt: "2026-12-13T09:00:00Z",
    id: "apr_1",
    url: "https://app.example.test/approve/apr_1",
    input: null,
    changes: [],
    approval: {},
    ...extra,
  };
}

function approver(answer: Decision) {
  const asked: Parameters<Approver["approve"]>[0][] = [];
  const deliverd: Approver = {
    async approve(options) {
      asked.push(options);
      return answer;
    },
  };
  return { deliverd, asked };
}

/*
 * A Genkit response as `ai.generate()` returns one when a tool called
 * `ctx.interrupt()`: finishReason "interrupted", the paused tool requests in
 * `interrupts`, the conversation in `messages`.
 */
const interrupted = (...calls: [string, string, unknown][]): GenkitResponse & { text: string } => ({
  text: "",
  finishReason: "interrupted",
  messages: [{ role: "user", content: [{ text: "Refund order 1042" }] }],
  interrupts: calls.map(([name, ref, input]) => ({ toolRequest: { name, ref, input }, metadata: { interrupt: { reason: "needs finance" } } })),
});
const finished = (text: string) => ({ text, finishReason: "stop", messages: [] });

describe("Genkit interrupts", () => {
  it("restarts an approved tool with resumed.toolApproved, keyed by the tool request's ref", async () => {
    const { deliverd, asked } = approver(decision("approved"));
    const resume = (await resolveGenkitInterrupts(interrupted(["issue_refund", "r1", { orderId: "1042" }]), { deliverd, approvers: ["finance"], runId: "s1" }))!;
    expect(asked[0]).toMatchObject({ externalId: "genkit:s1:r1", approvers: ["finance"], title: "Allow the agent to run issue_refund" });
    expect(resume.respond).toEqual([]);
    expect(resume.restart[0]!.toolRequest).toEqual({ name: "issue_refund", ref: "r1", input: { orderId: "1042" } });
    expect(resume.restart[0]!.metadata).toMatchObject({ interrupt: { reason: "needs finance" }, resumed: { toolApproved: true, approvedBy: "Dana" } });
  });

  it("restarts with the approver's corrected values", async () => {
    const { deliverd } = approver(decision("approved", { input: { orderId: "1042", amount: 50 } }));
    const resume = (await resolveGenkitInterrupts(interrupted(["issue_refund", "r1", { orderId: "1042", amount: 500 }]), { deliverd }))!;
    expect(resume.restart[0]!.toolRequest.input).toEqual({ orderId: "1042", amount: 50 });
  });

  it("answers a declined tool with the person's reason, as the tool's output", async () => {
    const { deliverd } = approver(decision("rejected", { note: "Wrong customer." }));
    const resume = (await resolveGenkitInterrupts(interrupted(["issue_refund", "r1", {}]), { deliverd }))!;
    expect(resume.restart).toEqual([]);
    expect(resume.respond[0]!.toolResponse.name).toBe("issue_refund");
    expect(resume.respond[0]!.toolResponse.ref).toBe("r1");
    expect(String((resume.respond[0]!.toolResponse.output as { error: string }).error)).toMatch(/declined running issue_refund by Dana\. Their reason: Wrong customer\./);
  });

  it("leaves interrupts that `when` does not name for your own code", async () => {
    const { deliverd, asked } = approver(decision("approved"));
    const r = interrupted(["ask_user", "q1", { question: "Which order?" }], ["issue_refund", "r1", {}]);
    const resume = (await resolveGenkitInterrupts(r, { deliverd, when: (tool) => tool === "issue_refund" }))!;
    expect(asked).toHaveLength(1);
    expect(resume.restart.map((p) => p.toolRequest.name)).toEqual(["issue_refund"]);
    expect(await resolveGenkitInterrupts(interrupted(["ask_user", "q1", {}]), { deliverd, when: () => false })).toBeNull();
  });

  it("does nothing for a finished response", async () => {
    const { deliverd, asked } = approver(decision("approved"));
    expect(await resolveGenkitInterrupts(finished("done"), { deliverd })).toBeNull();
    expect(asked).toHaveLength(0);
  });

  it("resumes until nothing waits, sending the conversation back", async () => {
    const { deliverd } = approver(decision("approved"));
    const calls: { resume: GenkitResume; messages: unknown[] | undefined }[] = [];
    const first = interrupted(["issue_refund", "r1", {}]);
    const out = await generateWithDeliverdInterrupts(
      async (resume, messages) => {
        calls.push({ resume, messages });
        return finished("Refunded order 1042.");
      },
      Promise.resolve(first),
      { deliverd }
    );
    expect(out.text).toBe("Refunded order 1042.");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.messages).toBe(first.messages);
  });

  it("stops rather than asking forever", async () => {
    const { deliverd } = approver(decision("approved"));
    const again = interrupted(["issue_refund", "r1", {}]);
    await expect(generateWithDeliverdInterrupts(async () => again, again, { deliverd, maxRounds: 2 })).rejects.toThrow(/after 2 rounds/);
  });
});

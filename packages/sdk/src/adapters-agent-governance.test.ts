import { describe, expect, it } from "vitest";
import {
  governWithDeliverd,
  sendToolkitAudit,
  toolkitActionDigest,
  ToolkitRefusal,
  type ToolkitApprover,
  type ToolkitPolicyDecision,
} from "./adapters/index.js";
import { DeliverdTimeoutError } from "./errors.js";
import type { Decision, GateDecision } from "./types.js";

/**
 * Microsoft's Agent Governance Toolkit with Deliverd behind
 * `require_approval`. The toolkit decides first; only its
 * `require_approval` reaches a person, and a no never runs the tool.
 */

const engineSaying = (decision: Partial<ToolkitPolicyDecision>) => ({
  calls: [] as [string, Record<string, unknown>][],
  evaluatePolicy(agentDid: string, context: Record<string, unknown>) {
    this.calls.push([agentDid, context]);
    return { allowed: false, action: "require_approval", approvers: [], ...decision } as ToolkitPolicyDecision;
  },
});

function decision(status: Decision["status"], extra: Partial<Decision> = {}): Decision {
  return {
    approved: status === "approved",
    status,
    note: null,
    decidedBy: "Dana",
    decidedById: "u1",
    decidedAt: "2026-12-21T09:00:00Z",
    id: "apr_1",
    url: "https://app.example.test/approve/apr_1",
    input: null,
    changes: [],
    approval: {},
    ...extra,
  } as Decision;
}

function client(answer: Decision | Error, gateAnswer?: Partial<GateDecision>, tokenOk = true) {
  const asked: Record<string, unknown>[] = [];
  const gated: Record<string, unknown>[] = [];
  const deliverd: ToolkitApprover = {
    async approve(options) {
      asked.push(options as Record<string, unknown>);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async gate(options) {
      gated.push(options as Record<string, unknown>);
      return { allowed: true, status: "allowed", reason: null, rule: null, input: options.input, changes: [], id: "gr_1", approvalUrl: null, decisionToken: "tok", gate: null, ...gateAnswer } as GateDecision;
    },
    decisionTokens: {
      async verify() {
        return tokenOk ? ({ ok: true, claims: {} } as never) : ({ ok: false, reason: "input_mismatch" } as never);
      },
    },
  };
  return { deliverd, asked, gated };
}

const base = { agentDid: "did:agentmesh:payments", action: "payments.transfer" };

describe("governWithDeliverd", () => {
  it("runs a call the toolkit allows without asking anyone", async () => {
    const { deliverd, asked } = client(decision("approved"));
    const engine = engineSaying({ allowed: true, action: "allow" });
    const run = governWithDeliverd(async (i: { amount: number }) => i.amount * 2, { ...base, deliverd, engine });
    await expect(run({ amount: 21 })).resolves.toBe(42);
    expect(asked).toHaveLength(0);
    expect(engine.calls[0]).toEqual(["did:agentmesh:payments", { action: "payments.transfer", amount: 21 }]);
  });

  it("refuses a call the toolkit denies, and never runs it", async () => {
    const { deliverd, asked } = client(decision("approved"));
    let ran = false;
    const run = governWithDeliverd(async () => (ran = true), { ...base, deliverd, engine: engineSaying({ action: "deny", reason: "Over limit." }) });
    await expect(run({})).rejects.toThrow(/does not allow payments.transfer\. Over limit\./);
    expect(ran).toBe(false);
    expect(asked).toHaveLength(0);
  });

  it("files require_approval in Deliverd, bound to the toolkit's decision, and runs on a yes", async () => {
    const { deliverd, asked } = client(decision("approved"));
    const engine = engineSaying({ matchedRule: "large-transfer", policyName: "payments", approvers: ["finance-leads", "cfo"] });
    const run = governWithDeliverd(async (i: { amount: number }) => `sent ${i.amount}`, {
      ...base,
      deliverd,
      engine,
      approverMap: { "finance-leads": "finance" },
      policyVersion: "2026.12",
    });
    await expect(run({ amount: 4200 })).resolves.toBe("sent 4200");
    const digest = toolkitActionDigest(base.agentDid, base.action, { amount: 4200 });
    expect(asked[0]).toMatchObject({
      approvers: ["finance", "cfo"],
      externalId: `agt:${digest}`,
      input: { amount: 4200 },
      metadata: {
        source: "agent-governance-toolkit",
        toolkit: { actionDigest: digest, agentId: base.agentDid, operation: base.action, rule: "large-transfer", policy: "payments", policyVersion: "2026.12" },
      },
    });
    expect(String(asked[0]!.description)).toContain("Rule large-transfer in payments asks for a person.");
  });

  it("asks once for the same call: a retry finds the same request", () => {
    expect(toolkitActionDigest("a", "x", { b: 1, a: 2 })).toBe(toolkitActionDigest("a", "x", { a: 2, b: 1 }));
    expect(toolkitActionDigest("a", "x", { a: 1 })).not.toBe(toolkitActionDigest("a", "x", { a: 2 }));
  });

  it("does not run on a no, and tells the model why", async () => {
    const { deliverd } = client(decision("rejected", { note: "Wrong payee." }));
    let ran = false;
    const run = governWithDeliverd(async () => (ran = true), { ...base, deliverd, engine: engineSaying({}) });
    const err = await run({}).catch((e) => e);
    expect(err).toBeInstanceOf(ToolkitRefusal);
    expect(err.message).toMatch(/declined running payments.transfer by Dana\. Their reason: Wrong payee\./);
    expect(ran).toBe(false);
  });

  it("leaves a wait that ran out open, and does not run", async () => {
    const { deliverd } = client(new DeliverdTimeoutError("apr_1", "pending"));
    const err = await governWithDeliverd(async () => 1, { ...base, deliverd, engine: engineSaying({}) })({}).catch((e) => e);
    expect(err).toBeInstanceOf(ToolkitRefusal);
    expect(err.message).toMatch(/still open in Deliverd/);
  });

  it("runs what the approver corrected, not what the model proposed", async () => {
    const { deliverd } = client(decision("approved", { input: { amount: 400 }, changes: [{ field: "amount", from: 4000, to: 400 }] as never }));
    const run = governWithDeliverd(async (i: { amount: number }) => i.amount, { ...base, deliverd, engine: engineSaying({}) });
    await expect(run({ amount: 4000 })).resolves.toBe(400);
  });

  it("sends a mapped action to its gate and checks the decision token before running", async () => {
    const { deliverd, gated, asked } = client(decision("approved"));
    const run = governWithDeliverd(async (i: { amount: number }) => i.amount, { ...base, deliverd, engine: engineSaying({}), gateAction: "finance.transfer" });
    await expect(run({ amount: 10 })).resolves.toBe(10);
    expect(asked).toHaveLength(0);
    expect(gated[0]).toMatchObject({ action: "finance.transfer", input: { amount: 10 } });
  });

  it("does not run when the gate's decision token does not verify", async () => {
    const { deliverd } = client(decision("approved"), {}, false);
    const run = governWithDeliverd(async () => 1, { ...base, deliverd, engine: engineSaying({}), gateAction: "finance.transfer" });
    await expect(run({})).rejects.toThrow(/could not be verified \(input_mismatch\)/);
  });
});

describe("sendToolkitAudit", () => {
  it("posts the log as written, or as entries, with the run it belongs to", async () => {
    const sent: unknown[] = [];
    const deliverd = { http: { request: async (o: unknown) => (sent.push(o), { batchId: "b1" }) as never } };
    await sendToolkitAudit(deliverd, '{"entries":[]}');
    await sendToolkitAudit(deliverd, [{ entry_id: "e1" }], { flowId: "f1" });
    expect(sent).toEqual([
      { method: "POST", path: "/toolkit/events", body: { content: '{"entries":[]}' } },
      { method: "POST", path: "/toolkit/events", body: { entries: [{ entry_id: "e1" }], flowId: "f1" } },
    ]);
  });
});

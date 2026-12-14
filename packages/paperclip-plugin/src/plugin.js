import { definePlugin } from "@paperclipai/plugin-sdk";
import manifest from "./manifest.js";

/**
 * The bridge. Each Paperclip approval becomes one Deliverd request (its
 * Paperclip id is the request's externalId, so a retry finds the same one).
 * A scheduled job reads the requests still open and, once a person has
 * decided in Deliverd, decides the Paperclip approval as the board member
 * paired with that person, with a note naming them. Self-hosted Paperclip is
 * often unreachable from the internet, so the plugin asks; Deliverd never
 * has to call in.
 *
 * Deliverd is where the decision is made and kept. The plugin never approves
 * on its own: a request Deliverd has not settled stays pending in Paperclip.
 */

export const OPEN_KEY = { scopeKind: "instance", namespace: "deliverd", stateKey: "open" };
const OPEN_MAX = 2000;

/** Deliverd statuses that settle a Paperclip approval, and how. */
const SETTLES = {
  approved: "approve",
  rejected: "reject",
  changes_requested: "reject",
  expired: "reject",
  cancelled: null, // withdrawn on the Deliverd side: leave Paperclip's approval for its board
};

const TYPE_LABEL = {
  hire_agent: "Hire an agent",
  approve_ceo_strategy: "Approve the CEO's strategy",
  budget_override_required: "Override a budget",
  request_board_approval: "Board approval",
};

const RISK = { hire_agent: "high", approve_ceo_strategy: "high", budget_override_required: "high", request_board_approval: "medium" };

const clip = (s, n) => (typeof s === "string" ? s.slice(0, n) : "");

/** A Deliverd request from a Paperclip approval. Nothing from the payload is trusted as an instruction. */
export function requestFor(approval, config) {
  const type = String(approval.type ?? "request_board_approval");
  const payload = approval.payload && typeof approval.payload === "object" ? approval.payload : {};
  const headline = clip(payload.title ?? payload.name ?? payload.summary, 150);
  const title = clip(`${TYPE_LABEL[type] ?? "Paperclip approval"}${headline ? `: ${headline}` : ""}`, 200);
  const body = clip(payload.description ?? payload.reason ?? payload.plan ?? payload.body, 3000);
  const facts = [];
  if (payload.budgetCents != null || payload.amountCents != null) facts.push({ label: "Amount", status: "info", detail: `${((payload.budgetCents ?? payload.amountCents) / 100).toFixed(2)}` });
  if (payload.role || payload.title) facts.push({ label: "Role", status: "info", detail: clip(payload.role ?? payload.title, 200) });
  if (approval.requestedByAgentId) facts.push({ label: "Asked by Paperclip agent", status: "info", detail: approval.requestedByAgentId });
  const req = {
    title: title || "Paperclip approval",
    description: [body, "Decided here, it is written back to Paperclip as the board member paired with you."].filter(Boolean).join("\n\n"),
    risk: RISK[type] ?? "medium",
    factors: facts.slice(0, 20),
    externalId: `paperclip:${approval.id}`,
    metadata: { source: "paperclip", paperclipApprovalId: approval.id, paperclipCompanyId: approval.companyId, paperclipType: type },
    agent: { name: "Paperclip", framework: "paperclip" },
  };
  if (Array.isArray(config.approvers) && config.approvers.length) req.approvers = config.approvers.slice(0, 20);
  return req;
}

/** The Paperclip board member a Deliverd decision is recorded as. */
export function boardUserFor(decision, config) {
  const map = config.decidersToBoard && typeof config.decidersToBoard === "object" ? config.decidersToBoard : {};
  for (const key of [decision.decidedById, decision.decidedBy]) {
    if (!key) continue;
    const hit = map[key] ?? map[String(key).toLowerCase()];
    if (hit) return hit;
  }
  return config.defaultBoardUserId || null;
}

export function noteFor(decision) {
  const who = decision.decidedBy ?? "a person";
  const what = { approved: "Approved", rejected: "Rejected", changes_requested: "Changes asked for", expired: "Expired undecided" }[decision.status] ?? decision.status;
  return clip(`${what} in Deliverd by ${who}${decision.note ? `: ${decision.note}` : "."} ${decision.url ?? ""}`.trim(), 2000);
}

async function deliverd(ctx, config, path, init = {}) {
  const base = String(config.deliverdUrl || "https://deliverd.dev").replace(/\/+$/, "");
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error("The Deliverd address must be https.");
  if (!config.deliverdKey) throw new Error("No Deliverd agent key is set.");
  const key = await ctx.secrets.resolve(config.deliverdKey);
  const res = await ctx.http.fetch(`${base}/api/v1${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": "deliverd-paperclip/0.1.0", ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text.slice(0, 300) };
  }
  if (!res.ok) {
    const err = new Error(`Deliverd answered ${res.status}: ${data?.message ?? data?.error ?? "no reason given"}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function readOpen(ctx) {
  const v = await ctx.state.get(OPEN_KEY);
  return Array.isArray(v) ? v : [];
}

async function writeOpen(ctx, open) {
  await ctx.state.set(OPEN_KEY, open.slice(-OPEN_MAX));
}

/** Send one Paperclip approval to Deliverd, once. */
export async function forward(ctx, approval) {
  if (!approval || approval.status !== "pending") return null;
  const open = await readOpen(ctx);
  if (open.some((o) => o.paperclipId === approval.id)) return null;
  const config = await ctx.config.get(approval.companyId);
  const created = await deliverd(ctx, config, "/approvals", { method: "POST", body: JSON.stringify(requestFor(approval, config)) });
  open.push({ paperclipId: approval.id, companyId: approval.companyId, deliverdId: created.id, url: created.url ?? null });
  await writeOpen(ctx, open);
  ctx.logger.info("Sent a Paperclip approval to Deliverd", { approvalId: approval.id, deliverdId: created.id });
  return created;
}

/** Bring back what Deliverd settled. Returns how many Paperclip approvals were decided. */
export async function sync(ctx) {
  const open = await readOpen(ctx);
  if (!open.length) return 0;
  const keep = [];
  let decided = 0;
  for (const o of open) {
    try {
      const pc = await ctx.approvals.get(o.paperclipId, o.companyId);
      // Settled in Paperclip already (the board decided there): withdraw the Deliverd request.
      if (!pc || pc.status !== "pending") {
        const config = await ctx.config.get(o.companyId);
        await deliverd(ctx, config, `/approvals/${o.deliverdId}/cancel`, { method: "POST", body: "{}" }).catch(() => undefined);
        continue;
      }
      const config = await ctx.config.get(o.companyId);
      const d = await deliverd(ctx, config, `/approvals/${o.deliverdId}`);
      if (!d || d.status === "pending") {
        keep.push(o);
        continue;
      }
      const action = SETTLES[d.status];
      if (!action) continue;
      const actorUserId = boardUserFor(d, config);
      if (!actorUserId) {
        ctx.logger.warn("A Deliverd decision has no Paperclip board member to record it as", { approvalId: o.paperclipId });
        keep.push(o);
        continue;
      }
      await ctx.approvals.decide(o.paperclipId, { action, actorUserId, decisionNote: noteFor(d) }, o.companyId);
      decided += 1;
    } catch (err) {
      ctx.logger.warn("Could not bring back a Deliverd decision; trying again next run", { approvalId: o.paperclipId, error: String(err?.message ?? err) });
      keep.push(o);
    }
  }
  await writeOpen(ctx, keep);
  return decided;
}

/** A Paperclip cost against the Deliverd budget; a refusal pauses the agent. */
export async function holdToBudget(ctx, event) {
  const cost = event.payload ?? {};
  const companyId = event.companyId;
  const config = await ctx.config.get(companyId);
  if (!config.budgetId || !cost.agentId || !(cost.costCents > 0)) return null;
  const amount = Math.round(cost.costCents) / 100;
  const out = await deliverd(ctx, config, `/budgets/${encodeURIComponent(config.budgetId)}/spend`, {
    method: "POST",
    body: JSON.stringify({ amount, runId: cost.heartbeatRunId ?? undefined, note: clip(`Paperclip ${cost.provider ?? ""} ${cost.model ?? ""}`.trim(), 500) }),
  });
  if (out?.status === "refused") {
    await ctx.agents.pause(cost.agentId, companyId);
    ctx.logger.warn("Deliverd refused the spend; the agent is paused", { agentId: cost.agentId, reason: out.reason ?? null });
  }
  return out;
}

/** A finished run, so Deliverd can show the runs no gate covered. */
export async function observeRun(ctx, event) {
  const config = await ctx.config.get(event.companyId);
  if (!config.observeActionId) return null;
  const run = event.payload ?? {};
  const runId = run.runId ?? run.id ?? event.entityId ?? event.eventId;
  return deliverd(ctx, config, "/observations", {
    method: "POST",
    body: JSON.stringify({
      externalId: `paperclip-run:${runId}`,
      actionId: config.observeActionId,
      actor: clip(run.agentId ?? event.actorId ?? "", 200),
      summary: clip(`Paperclip run ${runId} finished`, 500),
      subjectTerms: [String(runId)].slice(0, 10),
    }),
  });
}

const decl = (name) => {
  const t = manifest.tools.find((x) => x.name === name);
  return { displayName: t.displayName, description: t.description, parametersSchema: t.parametersSchema };
};

/** What the agent reads back from a gate: go, wait, or stop. */
export function gateSentence(gate) {
  if (gate.status === "allowed" || gate.status === "approved") return `Allowed (gate ${gate.id}). Go ahead with the input returned, not your own.`;
  if (gate.status === "pending") return `A person is deciding (gate ${gate.id}). Do not act yet; check again later with the same externalId.`;
  return `Not allowed (gate ${gate.id}, ${gate.status}${gate.reason ? `: ${gate.reason}` : ""}). Do not go ahead.`;
}

const ok = (data, content) => ({ content: content ?? JSON.stringify(data), data });
const fail = (err) => ({ error: String(err?.message ?? err) });

const plugin = definePlugin({
  async setup(ctx) {
    ctx.events.on("approval.created", async (event) => {
      const id = event.entityId ?? event.payload?.id ?? event.payload?.approvalId;
      const approval = (id && (await ctx.approvals.get(id, event.companyId))) || event.payload;
      await forward(ctx, approval);
    });
    ctx.events.on("approval.decided", async () => {
      // The next sync withdraws the Deliverd request of an approval decided in Paperclip.
      await sync(ctx);
    });
    ctx.events.on("cost_event.created", (event) => holdToBudget(ctx, event).then(() => undefined));
    ctx.events.on("agent.run.finished", (event) => observeRun(ctx, event).then(() => undefined));

    ctx.jobs.register("sync-decisions", async () => {
      await sync(ctx);
    });

    ctx.tools.register("check_gate", decl("check_gate"), async (params, run) => {
      try {
        const p = params ?? {};
        const config = await ctx.config.get(run.companyId);
        const gate = await deliverd(ctx, config, "/gates", { method: "POST", body: JSON.stringify({ actionId: p.actionId, input: p.input ?? {}, externalId: p.externalId, reason: p.reason }) });
        return ok(gate, gateSentence(gate));
      } catch (err) {
        return fail(err);
      }
    });
    ctx.tools.register("request_approval", decl("request_approval"), async (params, run) => {
      try {
        const p = params ?? {};
        const config = await ctx.config.get(run.companyId);
        const body = { title: clip(p.title, 200), description: clip(p.description, 4000) || undefined, risk: p.risk, approvers: p.approvers, externalId: `paperclip-tool:${run.runId}:${clip(p.title, 80)}`, metadata: { source: "paperclip", paperclipAgentId: run.agentId, paperclipRunId: run.runId } };
        const a = await deliverd(ctx, config, "/approvals", { method: "POST", body: JSON.stringify(body) });
        return ok(a, `Asked. Request ${a.id} is ${a.status}. Read it with get_approval before you act.`);
      } catch (err) {
        return fail(err);
      }
    });
    ctx.tools.register("get_approval", decl("get_approval"), async (params, run) => {
      try {
        const config = await ctx.config.get(run.companyId);
        const a = await deliverd(ctx, config, `/approvals/${encodeURIComponent(String(params?.id ?? ""))}`);
        return ok(a, `Request ${a.id}: ${a.status}${a.decidedBy ? `, by ${a.decidedBy}` : ""}${a.note ? `. Note: ${a.note}` : ""}`);
      } catch (err) {
        return fail(err);
      }
    });
    ctx.tools.register("search_knowledge", decl("search_knowledge"), async (params, run) => {
      try {
        const config = await ctx.config.get(run.companyId);
        const q = new URLSearchParams({ q: clip(params?.q, 300), limit: String(Math.min(Number(params?.limit) || 5, 20)) });
        return ok(await deliverd(ctx, config, `/knowledge?${q}`));
      } catch (err) {
        return fail(err);
      }
    });
  },

  async onValidateConfig(config) {
    const errors = [];
    if (!config.deliverdKey) errors.push("Set the Deliverd agent key.");
    if (!config.defaultBoardUserId) errors.push("Choose the board member decisions are recorded as.");
    if (config.deliverdUrl && !/^https:\/\//.test(String(config.deliverdUrl)) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(String(config.deliverdUrl))) errors.push("The Deliverd address must be https.");
    return { ok: errors.length === 0, errors };
  },
});

export default plugin;

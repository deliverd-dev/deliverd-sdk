import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin, { OPEN_KEY, boardUserFor, gateSentence, requestFor } from "../src/plugin.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const BOARD_DAVE = "22222222-2222-4222-8222-222222222222";
const BOARD_DEFAULT = "33333333-3333-4333-8333-333333333333";
const config = {
  deliverdUrl: "https://deliverd.example",
  deliverdKey: "secret-ref-1",
  defaultBoardUserId: BOARD_DEFAULT,
  decidersToBoard: { "dave@example.com": BOARD_DAVE },
};

/** A fake Deliverd: records each call, answers from `routes`. */
let calls;
let routes;
const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  routes = {};
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? "GET"} ${u.pathname}`;
    calls.push({ key, url: String(url), headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const answer = routes[key];
    if (!answer) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    const [status, body] = typeof answer === "function" ? answer() : answer;
    return new Response(JSON.stringify(body), { status });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function approval(over = {}) {
  const now = new Date();
  return {
    id: "pc-appr-1",
    companyId: COMPANY,
    type: "hire_agent",
    requestedByAgentId: "pc-agent-ceo",
    requestedByUserId: null,
    status: "pending",
    payload: { title: "Claims triage agent", description: "Hire an agent to triage first notice of loss." },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function member(userId) {
  const now = new Date();
  return { id: `m-${userId}`, companyId: COMPANY, principalType: "user", principalId: userId, status: "active", membershipRole: "owner", grants: [], createdAt: now, updatedAt: now };
}

async function setUp(seed = {}) {
  const h = createTestHarness({ manifest, config });
  h.seed({ approvals: [approval()], accessMembers: [member(BOARD_DAVE), member(BOARD_DEFAULT)], ...seed });
  await plugin.definition.setup(h.ctx);
  return h;
}

test("a Paperclip approval becomes one Deliverd request, keyed by its id", async () => {
  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending", url: "https://deliverd.example/approvals/dl-1" }];
  const h = await setUp();
  await h.emit("approval.created", { id: "pc-appr-1" }, { companyId: COMPANY, entityId: "pc-appr-1" });
  await h.emit("approval.created", { id: "pc-appr-1" }, { companyId: COMPANY, entityId: "pc-appr-1" });
  const posts = calls.filter((c) => c.key === "POST /api/v1/approvals");
  assert.equal(posts.length, 1, "sent twice");
  assert.equal(posts[0].body.externalId, "paperclip:pc-appr-1");
  assert.equal(posts[0].body.risk, "high");
  assert.match(posts[0].body.title, /^Hire an agent: Claims triage agent/);
  assert.equal(posts[0].headers.Authorization, "Bearer resolved:secret-ref-1");
  const open = await h.ctx.state.get(OPEN_KEY);
  assert.deepEqual(open.map((o) => o.deliverdId), ["dl-1"]);
});

test("a pending Deliverd request leaves the Paperclip approval pending", async () => {
  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending" }];
  routes["GET /api/v1/approvals/dl-1"] = [200, { id: "dl-1", status: "pending" }];
  const h = await setUp();
  await h.emit("approval.created", {}, { companyId: COMPANY, entityId: "pc-appr-1" });
  await h.runJob("sync-decisions");
  assert.equal((await h.ctx.approvals.get("pc-appr-1", COMPANY)).status, "pending");
  assert.equal((await h.ctx.state.get(OPEN_KEY)).length, 1);
});

test("a Deliverd approval is written back as the paired board member, with a note naming the decider", async () => {
  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending" }];
  routes["GET /api/v1/approvals/dl-1"] = [200, { id: "dl-1", status: "approved", decidedBy: "dave@example.com", decidedById: "dl-user-1", note: "Fine for the pilot", url: "https://deliverd.example/approvals/dl-1" }];
  const h = await setUp();
  await h.emit("approval.created", {}, { companyId: COMPANY, entityId: "pc-appr-1" });
  await h.runJob("sync-decisions");
  const a = await h.ctx.approvals.get("pc-appr-1", COMPANY);
  assert.equal(a.status, "approved");
  assert.equal(a.decidedByUserId, BOARD_DAVE);
  assert.match(a.decisionNote, /Approved in Deliverd by dave@example.com: Fine for the pilot/);
  assert.equal((await h.ctx.state.get(OPEN_KEY)).length, 0);
});

test("changes asked for in Deliverd reject in Paperclip, as the default board member when the decider is not paired", async () => {
  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending" }];
  routes["GET /api/v1/approvals/dl-1"] = [200, { id: "dl-1", status: "changes_requested", decidedBy: "someone@example.com", note: "Smaller budget" }];
  const h = await setUp();
  await h.emit("approval.created", {}, { companyId: COMPANY, entityId: "pc-appr-1" });
  await h.runJob("sync-decisions");
  const a = await h.ctx.approvals.get("pc-appr-1", COMPANY);
  assert.equal(a.status, "rejected");
  assert.equal(a.decidedByUserId, BOARD_DEFAULT);
});

test("an approval the board settled in Paperclip withdraws the Deliverd request", async () => {
  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending" }];
  routes["POST /api/v1/approvals/dl-1/cancel"] = [200, { id: "dl-1", status: "cancelled" }];
  const h = await setUp();
  await h.emit("approval.created", {}, { companyId: COMPANY, entityId: "pc-appr-1" });
  await h.ctx.approvals.decide("pc-appr-1", { action: "approve", actorUserId: BOARD_DAVE }, COMPANY);
  await h.runJob("sync-decisions");
  assert.ok(calls.some((c) => c.key === "POST /api/v1/approvals/dl-1/cancel"), "the Deliverd request was not withdrawn");
  assert.equal((await h.ctx.state.get(OPEN_KEY)).length, 0);
});

test("Deliverd unreachable: nothing is decided and the request is kept for the next run", async () => {
  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending" }];
  routes["GET /api/v1/approvals/dl-1"] = [503, { error: "unavailable" }];
  const h = await setUp();
  await h.emit("approval.created", {}, { companyId: COMPANY, entityId: "pc-appr-1" });
  await h.runJob("sync-decisions");
  assert.equal((await h.ctx.approvals.get("pc-appr-1", COMPANY)).status, "pending");
  assert.equal((await h.ctx.state.get(OPEN_KEY)).length, 1);
});

test("a decider whose board member left Paperclip decides nothing; the request waits", async () => {
  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending" }];
  routes["GET /api/v1/approvals/dl-1"] = [200, { id: "dl-1", status: "approved", decidedBy: "dave@example.com" }];
  const h = await setUp({ accessMembers: [member(BOARD_DEFAULT)] });
  await h.emit("approval.created", {}, { companyId: COMPANY, entityId: "pc-appr-1" });
  await h.runJob("sync-decisions");
  assert.equal((await h.ctx.approvals.get("pc-appr-1", COMPANY)).status, "pending");
  assert.equal((await h.ctx.state.get(OPEN_KEY)).length, 1);
});

test("a spend Deliverd refuses pauses the Paperclip agent", async () => {
  routes["POST /api/v1/budgets/bud-1/spend"] = [200, { status: "refused", reason: "Hard stop reached" }];
  const h = createTestHarness({ manifest, config: { ...config, budgetId: "bud-1" } });
  h.seed({ agents: [{ id: "pc-agent-1", companyId: COMPANY, name: "Claims triage", status: "idle" }] });
  await plugin.definition.setup(h.ctx);
  await h.emit("cost_event.created", { agentId: "pc-agent-1", costCents: 1250, heartbeatRunId: "run-9", provider: "anthropic", model: "claude" }, { companyId: COMPANY });
  const call = calls.find((c) => c.key === "POST /api/v1/budgets/bud-1/spend");
  assert.equal(call.body.amount, 12.5);
  assert.equal(call.body.runId, "run-9");
  assert.equal((await h.ctx.agents.get("pc-agent-1", COMPANY)).status, "paused");
});

test("an allowed spend leaves the agent running; no budget set sends nothing", async () => {
  routes["POST /api/v1/budgets/bud-1/spend"] = [200, { status: "allowed" }];
  const h = createTestHarness({ manifest, config: { ...config, budgetId: "bud-1" } });
  h.seed({ agents: [{ id: "pc-agent-1", companyId: COMPANY, name: "Claims triage", status: "idle" }] });
  await plugin.definition.setup(h.ctx);
  await h.emit("cost_event.created", { agentId: "pc-agent-1", costCents: 10 }, { companyId: COMPANY });
  assert.equal((await h.ctx.agents.get("pc-agent-1", COMPANY)).status, "idle");

  calls = [];
  const h2 = createTestHarness({ manifest, config });
  await plugin.definition.setup(h2.ctx);
  await h2.emit("cost_event.created", { agentId: "pc-agent-1", costCents: 10 }, { companyId: COMPANY });
  assert.equal(calls.length, 0);
});

test("the gate tool tells the agent to go only when Deliverd allows", async () => {
  routes["POST /api/v1/gates"] = [201, { id: "g-1", status: "pending", decision: "APPROVAL_REQUIRED" }];
  const h = await setUp();
  const r = await h.executeTool("check_gate", { actionId: "finance.refund", input: { amount: 40 }, externalId: "refund:1" }, { companyId: COMPANY, agentId: "a", runId: "r" });
  assert.match(r.content, /Do not act yet/);
  assert.match(gateSentence({ id: "g", status: "allowed" }), /Go ahead/);
  assert.match(gateSentence({ id: "g", status: "denied" }), /Do not go ahead/);
  assert.match(gateSentence({ id: "g", status: "approved" }), /Go ahead/);
});

test("a refused tool call reports the error to the agent rather than throwing", async () => {
  routes["POST /api/v1/approvals"] = [403, { message: "This agent is paused." }];
  const h = await setUp();
  const r = await h.executeTool("request_approval", { title: "Pay the invoice" }, { companyId: COMPANY, agentId: "a", runId: "r" });
  assert.match(r.error, /403: This agent is paused/);
});

test("the request carries no instruction from the payload beyond its text, and plain http is refused", async () => {
  const req = requestFor(approval({ payload: { title: "x".repeat(500) } }), {});
  assert.ok(req.title.length <= 200);
  assert.equal(req.approvers, undefined, "no approvers named: the reporting line in Deliverd decides");
  assert.deepEqual(requestFor(approval(), { approvers: ["ops@example.com"] }).approvers, ["ops@example.com"]);
  assert.equal(boardUserFor({ decidedBy: "nobody" }, {}), null);

  routes["POST /api/v1/approvals"] = [201, { id: "dl-1", status: "pending" }];
  const h = createTestHarness({ manifest, config: { ...config, deliverdUrl: "http://deliverd.example" } });
  h.seed({ approvals: [approval()] });
  await plugin.definition.setup(h.ctx);
  await assert.rejects(h.emit("approval.created", {}, { companyId: COMPANY, entityId: "pc-appr-1" }), /must be https/);
  assert.equal(calls.length, 0);
});

test("the manifest asks only for what the plugin uses", () => {
  assert.deepEqual(manifest.tools.map((t) => t.name).sort(), ["check_gate", "get_approval", "request_approval", "search_knowledge"]);
  assert.ok(!manifest.capabilities.includes("issues.update"));
  assert.ok(!manifest.capabilities.includes("agents.resume"), "resuming a paused agent stays a person's step");
  assert.equal(manifest.instanceConfigSchema.properties.deliverdKey.format, "secret-ref");
});

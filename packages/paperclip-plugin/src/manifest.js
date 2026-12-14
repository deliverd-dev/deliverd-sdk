/**
 * The Deliverd plugin for Paperclip: Paperclip's approvals decided in
 * Deliverd by the people who answer for the work, Deliverd's tools for
 * Paperclip agents, and Paperclip's spend held to a Deliverd budget.
 *
 * @type {import("@paperclipai/plugin-sdk").PaperclipPluginManifestV1}
 */
const manifest = {
  id: "deliverd.approvals",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Deliverd",
  description:
    "Decide Paperclip approvals in Deliverd, with reporting lines, audit and Teams or email approvals. Gives agents Deliverd's gate, approval and knowledge tools, and pauses an agent when its Deliverd budget says stop.",
  author: "Deliverd",
  categories: ["connector", "automation"],
  capabilities: [
    "events.subscribe",
    "approvals.read",
    "approvals.respond",
    "agents.read",
    "agents.pause",
    "http.outbound",
    "secrets.read-ref",
    "jobs.schedule",
    "plugin.state.read",
    "plugin.state.write",
    "agent.tools.register",
    "activity.log.write",
  ],
  entrypoints: { worker: "./src/worker.js" },
  instanceConfigSchema: {
    type: "object",
    required: ["deliverdUrl", "deliverdKey", "defaultBoardUserId"],
    properties: {
      deliverdUrl: {
        type: "string",
        title: "Deliverd address",
        description: "Where your Deliverd organisation lives, such as https://deliverd.dev.",
        default: "https://deliverd.dev",
      },
      deliverdKey: {
        type: "string",
        format: "secret-ref",
        title: "Deliverd agent key",
        description: "An agent key made in Deliverd under Agents, with approvals:write, approvals:read, gates:write and tasks:read.",
      },
      approvers: {
        type: "array",
        items: { type: "string" },
        title: "Who decides in Deliverd",
        description:
          "People, groups or workspaces in Deliverd, by email, id or name. Leave empty to use the reporting line set for this agent key in Deliverd, or the organisation's administrators.",
      },
      decidersToBoard: {
        type: "object",
        additionalProperties: { type: "string" },
        title: "Deliverd deciders to Paperclip board members",
        description:
          "Each Deliverd decider (email or member id) and the Paperclip user id the decision is recorded as. The Paperclip member must be an active human member of the company.",
      },
      defaultBoardUserId: {
        type: "string",
        title: "Board member for anyone not listed",
        description: "The Paperclip user id a decision is recorded as when its Deliverd decider is not in the list above. The note always names who decided in Deliverd.",
      },
      budgetId: {
        type: "string",
        title: "Deliverd budget (optional)",
        description: "A Deliverd budget id. Each Paperclip cost is reported against it; when Deliverd refuses, the agent is paused in Paperclip.",
      },
      observeActionId: {
        type: "string",
        title: "Deliverd action for finished runs (optional)",
        description: "A Deliverd action id, such as paperclip.run. Each finished agent run is recorded against it, so Deliverd shows which runs no gate covered.",
      },
    },
  },
  jobs: [
    {
      jobKey: "sync-decisions",
      displayName: "Bring back Deliverd decisions",
      description: "Every minute: reads the Deliverd requests still open and decides their Paperclip approvals as they are settled.",
      schedule: "* * * * *",
    },
  ],
  tools: [
    {
      name: "check_gate",
      displayName: "Check a Deliverd gate",
      description:
        "Before a consequential action, ask Deliverd whether the organisation's policy allows it or a person must decide. Act only on the answer and only with the input it returns.",
      parametersSchema: {
        type: "object",
        required: ["actionId", "input", "externalId"],
        properties: {
          actionId: { type: "string", description: "The registered Deliverd action, such as finance.refund." },
          input: { type: "object", description: "The arguments you will run with." },
          externalId: { type: "string", description: "Your id for this unit of work; a retry with the same id reads the same decision." },
          reason: { type: "string", description: "Why, shown to whoever decides." },
        },
      },
    },
    {
      name: "request_approval",
      displayName: "Ask a person in Deliverd",
      description: "Ask a person to approve something before you do it. Returns the request; read it again with get_approval until it is decided.",
      parametersSchema: {
        type: "object",
        required: ["title"],
        properties: {
          title: { type: "string", description: "What is being asked, as a headline." },
          description: { type: "string", description: "Why, what it affects, what it costs." },
          risk: { type: "string", enum: ["low", "medium", "high", "critical"] },
          approvers: { type: "array", items: { type: "string" }, description: "Who decides, by email; leave out to use the reporting line." },
        },
      },
    },
    {
      name: "get_approval",
      displayName: "Read a Deliverd request",
      description: "Read a Deliverd approval request: its status, who decided, the note and the input to run with.",
      parametersSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    },
    {
      name: "search_knowledge",
      displayName: "Search what the organisation agreed",
      description: "Before work that may have been done before, read what the organisation has confirmed in Deliverd.",
      parametersSchema: { type: "object", required: ["q"], properties: { q: { type: "string" }, limit: { type: "number" } } },
    },
  ],
};

export default manifest;

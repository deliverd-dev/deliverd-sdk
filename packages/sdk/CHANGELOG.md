# Changelog

> **Now published from a public repository. From 0.26.0, `@deliverd/sdk` is built and released from [deliverd-dev/deliverd-sdk](https://github.com/deliverd-dev/deliverd-sdk), Deliverd's public SDK repository, by GitHub Actions with npm's trusted publishing, so each release carries provenance linking it to the commit and workflow that built it. Versions up to 0.25.1 were published from a private repository under a single developer's account. Deliverd is growing, and as a company that supports open source it no longer made sense to keep it there: the source is now public, under the MIT licence. If npm shows a change of provenance or source repository at 0.26.0, this is why.**

## 0.47.0

A minor, for an addition. 0.46.0 went to npm on 12 December 2026 from
deliverd-sdk 7311b40.

### Added

- **LiveKit Agents.** `withDeliverdApproval(tool, { deliverd, ... })` wraps an
  `llm.tool(...)` so a call waits for a person: while they decide it calls
  `ctx.update(...)`, handing the conversation back so the agent keeps the
  caller informed, and a no is thrown as LiveKit's `ToolError` (pass
  `toolError: llm.ToolError`) or returned as the reason. Keyed
  `livekit:<toolCallId>`; an error asking is a refusal.
- **Genkit.** `generateWithDeliverdInterrupts` answers a Genkit turn that
  paused on a tool's `interrupt()`: approved, the tool is restarted with
  `resumed.toolApproved` (and the approver's corrected values); declined, it
  answers with the person's reason. `resolveGenkitInterrupts` does one round,
  and `pendingGenkitInterrupts` lists what a response is waiting on.
- **Microsoft's Agent Governance Toolkit.** `governWithDeliverd` wraps a
  tool with the toolkit's `PolicyEngine` first and Deliverd second: `allow`
  runs it, `deny` refuses it, and `require_approval` files a request carrying
  the toolkit's rule, policy and an action digest, then runs on a yes (with
  the approver's corrections). With `gateAction`, the call goes to a
  registered action's gate and its decision token is verified before the tool
  runs. A refusal throws `ToolkitRefusal`. `sendToolkitAudit` sends the
  toolkit's audit log to Records, where its hash chain is checked. For
  organisations with the toolkit link switched on.
- **Keeping an app.** `reports.publish()` and `reports.update()` take
  `source` (the project behind a React or Vite build, with its
  `buildCommand`), kept beside the version and never served, and
  `appBrief`, proposed to Knowledge for a person to confirm. A built app is
  not approved until its source is kept.

## 0.46.0

A minor, for an addition. 0.45.0 went to npm on 11 December 2026 from
deliverd-sdk 63dea26; this was opened as 0.45.1.

### Added

- **Who the agent acts for.** `deliverd.chain.delegate(subAgentId)` gets a
  token for a sub-agent you start, `deliverd.chain.actFor(personToken)` a
  token that names the person you act for (their OAuth token or a start code
  they made), and `deliverd.chain.chainToken(audience)` a signed chain token
  for a service you call. For organisations with the agent chain.
- **Stated or estimated.** `sources` on an approval says which values of
  `input` the agent took from what it read (`stated`) and which it worked out
  (`estimated`). The approver sees the mark next to each value, and the
  approval returns it as `sources`.

## 0.45.0

A minor, for an addition. 0.44.0 went to npm on 23 November 2026 from
deliverd-sdk 463d688; this was opened as 0.44.1.

### Added

- **The run view.** A run (a flow) can say what it is doing, one step at a
  time, so the people who look after the agent watch it live in Deliverd:
  `flow.step({ key, title, status, metric, writes })`, or
  `flow.track(step, work, describe)` around the work, which records the step
  running, then done with how long it took, or failed. Names and numbers
  only. A step that cannot be recorded never stops the work.
- **`trackNode`** in `@deliverd/sdk/adapters`: wrap a LangGraph node and each
  run of it is a step, under the node's name.

## 0.44.0

A minor, for an addition. 0.43.1 went to npm on 23 November 2026 from
deliverd-sdk a38de2d; this was opened as 0.43.2.

### Added

- **Map tools to registered actions** (#398). Every tool approval adapter
  takes `actions`, a map from tool name to a registered Deliverd action
  (`{ issue_refund: "finance.refund" }`). A mapped call goes to that action's
  gate, so the organisation's rules decide it (allow, refuse, or a person) and
  it is on the gate's record, whatever `when` says. The agent builder writes
  this map from the workflow.

- **OAuth for agents.** An agent can sign in with short-lived access tokens
  instead of sending a key on every request. Give the client an `oauth`
  option, or set `DELIVERD_CLIENT_ID` with `DELIVERD_CLIENT_SECRET` or
  `DELIVERD_PRIVATE_KEY`, and leave `apiKey` unset:

  ```ts
  const deliverd = new Deliverd({
    oauth: { clientId: process.env.DELIVERD_CLIENT_ID, privateKey: process.env.DELIVERD_PRIVATE_KEY },
  });
  ```

  The SDK gets a token from `/api/oauth/token` with the client credentials
  grant (a client secret, or a JWT signed with the agent's own RSA, EC P-256
  or Ed25519 key), caches it, renews it a minute before it runs out, and
  renews once if the API refuses it. `oauth: { subjectToken }` exchanges a
  platform's own token instead (Microsoft Entra Agent ID, an Azure managed
  identity, AWS, Google Cloud, GitHub Actions, Kubernetes). Create the client
  under Agents → Agents → the agent → OAuth. A key, when one is set, is used
  exactly as before. New exports: `agentTokenSource`, `clientAssertion`,
  `oauthFromEnv`, `AgentOAuthOptions`, `TokenSource`.

## 0.43.1

A patch. 0.43.0 went to npm on 22 November 2026 from deliverd-sdk 0c7c28f.

### Fixed

- **Microsoft Purview now applies its DLP rules to your app.** `purviewCheck()`
  computes the app's protection scope first
  (`protectionScopes/compute`, once an hour) and sends its ETag with each
  `processContent` call, as Microsoft requires; without it Purview answered
  with no actions even when a rule matched. When Purview says the policy
  changed, it computes again and asks once more. Add the Graph permission
  `ProtectionScopes.Compute.All` (or `.User`) beside `Content.Process.All`; if
  it is missing, the text is still asked about as before and compute is tried
  again after 15 minutes. Tested against a real DLP policy in a Microsoft 365
  E5 tenant: a card number with its expiry was blocked.

## 0.43.0

A minor, for an addition. 0.42.1 went to npm on 21 November 2026 from
deliverd-sdk 4e3f0f4; this was opened as 0.42.2.

### Added

- **`knowledge.flag()`: say an entry did not hold without rewriting it.** An
  agent that finds a confirmed entry wrong, out of date, incomplete or in
  conflict with another source flags it (`reason`, `note`, optional
  `suggestion` and `evidenceUrl`); with `reason: "missing"` and no `entryId`
  it says nothing answered what it needed. The entry is unchanged until a
  person revises it, retires it or dismisses the flag. A second open flag by
  the same caller on the same entry comes back with `resumed: true`.
- **`knowledge.listFlags()`**, newest first and open unless `status` says
  otherwise, paged with `nextCursor`: what a curator agent reads before it
  proposes revisions.
- **`answersFlagIds` on `knowledge.propose()`**: the flags a revision
  answers. They close when a person confirms it.
- **`openFlags` on confirmed entries** from `search()` and `get()`.
- **Open Knowledge Format import**: `knowledge.import({ files })` or
  `{ zipBase64 }` brings in an OKF v0.3 bundle. Every concept arrives as a
  proposal, with the bundle's own trust (human-reviewed, machine-confirmed or
  unverified, and whether it is stale) said in its source label.
  `ImportedKnowledge.format` says how the input was read. The API's
  `GET /knowledge/export?format=okf` exports one, zipped.

## 0.42.1

A patch. 0.42.0 went to npm on 21 November 2026 from deliverd-sdk 1a08335.

### Added

- **Development mode says where a real person comes in.** After the first
  simulated approval in a process, one line points to a free account
  (`DEVELOPMENT_SIGN_UP_URL`, tagged `utm_source=devmode`). Once per process, never when
  `CI` is set, and off with `DELIVERD_DEV_HINT=0` or when logging is off.

## 0.42.0

A minor, for an addition. 0.41.0 went to npm on 19 November 2026 from
deliverd-sdk 3b8fbb7; this was opened as 0.41.1.

### Added

- **`deliverd.events`: be told instead of asking.** Deliverd now speaks MCP
  Events (`io.modelcontextprotocol/events`, SEP-3415) on `/api/mcp/v2`, and
  the same log over REST. `events.waitForDecision({ approvalId })` (or
  `{ gateId }`) waits on one cursor for `approval.decided` / `gate.decided`
  instead of reading the request again and again, and falls back to reading
  it when the server has no events (an older self-hosted copy).
  `events.watch(name, args)` is an async iterator over every matching event;
  `events.poll()` and `events.list()` are the single calls. `approval.wait()`
  and `gate.wait()` are unchanged.
- **Two webhook events, opt-in:** `screen.held` (data screening held text for
  a person) and `drift.detected` (an agent's week departs from its month).
  An endpoint receives them only by naming them.

## 0.41.0

A minor, for an addition. 0.40.0 went to npm on 15 November 2026 from
deliverd-sdk 4790106; this was opened as 0.40.1.

### Added

- **`gate()` chooses what happens when Deliverd cannot be reached.**
  `onUnavailable: "deny" | "allow"` per call answers a network failure or a
  5xx on the first check with a refusal or a yes, marked `unavailable: true`,
  with an empty id and no decision token. The default stays `"throw"`. A 4xx
  is never answered this way, and neither is a wait for a person who is
  already deciding.
- **`model` and `traceparent` on a gate check.** Name the model doing the
  work, and the register record shows a model it does not hold. Pass the W3C
  `traceparent`, and where the organisation sends decisions to its own
  OpenTelemetry collector, the decision's span joins your trace.

## 0.40.0

A minor, for an addition. 0.39.1 went to npm on 15 November 2026 from
deliverd-sdk 2c0a749; this was opened as 0.39.2.

### Added

- **`@deliverd/sdk/adapters`: Xero and QuickBooks Online.** `classifyLedgerTool(ledger, tool, args)`
  reads one tool call to Xero's MCP server or agent toolkit, or to Intuit's
  QuickBooks MCP server, and says which finance action it is: approve a bill,
  record a payment, post a journal, a bank transaction, change a supplier's
  bank details, send an invoice, a credit note, payroll, a void, or any other
  write. A read is `null`. The action carries the amount, currency,
  counterparty and reference read from the call, so a rule such as
  `amount gte 5000` applies; bank details are masked to their last four
  characters. `classifyLedgerRequest(ledger, method, path, body)` does the same
  for a REST call. `FINANCE_ACTIONS` names the actions of the "Agents in the
  books" starter kit. The same map runs in Deliverd's ledger gateway and the
  MCP gate's `--ledger` option.

## 0.39.1

A patch. 0.39.0 went to npm on 15 November 2026 from deliverd-sdk b6a2c34.

### Changed

- **`deliverd.screen()` finds more identifiers**, the same as Deliverd Screen
  0.3.0: US ITINs, Canadian SINs, French NIRs, Spanish DNI/NIE numbers,
  Italian fiscal codes, Dutch BSNs, Polish PESEL numbers, German tax IDs,
  passport and VAT numbers, and bank details (US routing numbers, UK sort
  codes, account numbers), each with its check digit or after the word for it.
  The counts sent to Deliverd name the new kinds, which Deliverd's API accepts
  from this release's deploy onwards.

## 0.39.0

A minor, for an addition. 0.38.0 went to npm on 15 November 2026 from
deliverd-sdk 17b55b9; this was opened as 0.38.1.

### Added

- **`@deliverd/sdk/adapters`: Perplexity's Agent API.** `runPerplexityWithDeliverd(client, params, options)`
  creates a response and keeps answering it until it asks for nothing more:
  each `mcp_approval_request` from an MCP server or connector with
  `require_approval` is decided by a person and answered with an
  `mcp_approval_response` (a no carries the person's reason), and, given a
  `run` function, each `function_call` runs only on a yes. Follow-ups chain
  with `previous_response_id`, or with `replay: true` resend the conversation
  for accounts under zero data retention. `answerPerplexityApprovals()` and
  `runPerplexityFunctionCalls()` do one round, for a loop you own. Works with
  `@perplexity-ai/perplexity_ai` or the OpenAI SDK pointed at
  `https://api.perplexity.ai/v1`. Requests are keyed `perplexity:<id>`.

## 0.38.0

A minor, for an addition. 0.37.0 went to npm on 15 November 2026 from
deliverd-sdk 86a80b1; this was opened as 0.37.1.

### Added

- **`@deliverd/sdk/adapters`: OpenRouter's Agent SDK.** `deliverdPermissionRequest()`
  is a `PermissionRequest` hook for `@openrouter/agent`'s `callModel`: each
  call to a tool marked `requireApproval` is decided by a person, the run
  waits and carries on, and a no reaches the model with the person's reason.
  `resolveOpenRouterApprovals(result, options)` works across a pause instead:
  it asks about each pending call of a run saved with a `state` accessor and
  returns the `approveToolCalls` and `rejectToolCalls` to resume it with,
  keyed by conversation and call id so a restart never asks twice. Checked
  end to end against `@openrouter/agent` 1.2.1.
- **OpenRouter's own controls, with a person's yes.** `changeOpenRouterGuardrail()`
  reads a guardrail, shows a person each setting that would change (before
  and after; anything that loosens is high risk) and applies it only on a yes.
  `raiseOpenRouterKeyLimit()` does the same for one key's credit limit,
  showing what it has spent. Both run with your management key, which never
  reaches Deliverd; their requests match what `@openrouter/sdk` sends.
- **The AI use policy, for OpenRouter.** `deliverd.governance.aiUsePolicy()`
  reads the policy (`GET /api/v1/governance/ai-use-policy`), and
  `openRouterGuardrailForData(policy, data)` says whether OpenRouter may carry
  that data at all and with which guardrail settings: none for what consumer
  tools may take, zero data retention with training and publication off for
  what needs an enterprise tenant, and never what the policy keeps to a
  private deployment.
- **OpenRouter activity into the AI register.** `openRouterModelsInUse()` reads
  the last 30 days of activity by model; `registerOpenRouterModels()` adds the
  models nobody registered as found in use, supplier OpenRouter, for a person
  to triage.
- **`RegisterAiSystemInput`: `deploymentClass`, `entryType`, `buildOrBuy` and
  `supplier`,** which the API already accepted.

## 0.37.0

A minor, for an addition. 0.36.0 went to npm on 14 November 2026 from
deliverd-sdk 767872c; this was opened as 0.36.1.

### Added

- **`@deliverd/sdk/adapters`: `deliverdWebMcpAllow()`.** The `allow` that
  Vercel UI SDK's `registerTools` asks for, when the browser's own agent
  (ChatGPT's site tools, or any browser with WebMCP) can use your page. A step
  on a `data-agent-confirm` control goes to a person through your
  `uiSdkApprovalRoute`, marked `via: "webmcp"`, so the approver reads that it
  was the browser's agent and not one your app runs. A step the bridge's own
  `deliverdAllow` already put to a person is not asked about twice: UI SDK
  hands both hooks the same step, and a yes is used once.
- **`uiSdkApprovalRoute`: who asked.** `when` and `describe` take a third and
  second argument, `{ via }`, and the request's metadata carries `via`. A route
  can now send every press by the browser's agent to a person, and leave your
  own agent's unmarked presses alone. The page says who asked; nothing checks
  it, so use it to ask more often, never less.

### Why it matters

With no bridge `allow`, UI SDK lets the browser's agent through a
`data-agent-confirm` mark on `registerTools`' `allow` alone: `allow: () => true`
there presses the button with nobody asked. `deliverdWebMcpAllow` is a safe
thing to pass instead.

## 0.36.0

A minor, for an addition. 0.35.0 went to npm on 14 November 2026 from
deliverd-sdk 5bbd276; this was opened as 0.35.1.

### Added

- **`@deliverd/sdk/react`: `<DeliverdDecision clientSecret onDecided />`.**
  A decision session in a React page, in one component. It loads Deliverd
  Elements once, mounts the frame into a `<div>` it renders, passes
  `onReady`, `onVerified`, `onDecided` and `onExpired` through, and unmounts
  the frame when it goes away or the secret changes. `react` is an optional
  peer dependency (18 or later), needed only if you import this entry.
- **`@deliverd/sdk/elements`: `loadElements()`.** The same thing without
  React: loads `https://deliverd.dev/elements/v1.js` once (or uses the copy a
  `<script>` tag already loaded) and resolves to its `mountDecision`. Pass
  `origin` for a self-hosted deployment. Browser only.
- **`demo: true`.** Either way, mount the demo request instead of a real one:
  sample data, the code shown on screen, nothing recorded, and it frames on
  any site, so you can see the element and its events before you have an
  account.

## 0.35.0

A minor, for an addition. 0.34.0 went to npm on 12 November 2026 from
deliverd-sdk 02d0f5a; this was opened as 0.34.1.

### Added

- **Claude Managed Agents, hosted or self-hosted: a person answers the tool
  calls a permission policy holds.** A toolset with `permission_policy:
  always_ask` (MCP toolsets ask by default) pauses the session on
  `requires_action`; `answerManagedAgentConfirmations(client, sessionId,
  { deliverd })` asks a person about each held call and sends the answers as
  `user.tool_confirmation` events, with the person's reason as the
  `deny_message` on a no. `followManagedAgentSession` follows one session's
  stream; `watchManagedAgentSessions` polls for idle sessions, for a
  self-hosted server, which sends no webhooks. A call approved only with
  changes is declined with the approved values, an undecided call is left
  waiting for the next pass, and each call is one request keyed
  `managed-agents:<event id>`. Pass `new Anthropic()` from `@anthropic-ai/sdk`;
  nothing is imported from it.

## 0.34.0

A minor, for an addition. 0.33.0 went to npm on 7 November 2026 from fd1c513;
this was opened as 0.33.1.

### Added

- **Vercel's UI SDK: a person approves what an agent does in your interface.**
  `deliverdAllow({ endpoint })` is the `allow` hook for UI SDK's agent bridge
  (`createAgent` from `@ui-sdk/*/agent`). Steps on a `data-agent-confirm`
  control are sent to your own route, and `uiSdkApprovalRoute({ deliverd })`,
  a fetch-style `POST` handler, asks Deliverd and waits, so the agent key
  stays on the server. The approver reads the mark's sentence; a no, a wait
  that runs out (four minutes by default) or a failed route leaves the
  control untouched. `describeStep` is the default wording.

## 0.33.0

A minor, for an addition. 0.32.0 went to npm on 1 November 2026 from 31bd1eb;
this was opened as 0.32.1.

### Added

- **`@deliverd/sdk/verify`: check a decision where the action happens.**
  `requireDecision({ deliverd, action, input })` is Express/Connect middleware
  (`.fastify` for a Fastify preHandler) and `checkDecision(request, options)`
  does the same for fetch-style handlers. Either refuses with `403` unless the
  request carries a decision token (`Deliverd-Decision` header, or
  `Authorization: Deliverd <token>`) that Deliverd signed for exactly this
  action and input.
- **The agent that asked, and replay protection.** Tokens now name the
  Deliverd agent that asked (`agent`) and carry their own id (`jti`). Pass
  `agent` in the expectation to refuse a token another agent earned, and a
  `ReplayGuard` (`memoryReplayGuard()` for one process, or your own over Redis)
  to refuse the same token twice. `claimOnce` applies a guard to a result you
  verified yourself. Both claims are optional: tokens issued before them still
  verify, and a guard refuses one with no id rather than letting it through
  unguarded. New failure reasons: `wrong_agent`, `replayed`.

## 0.32.0

A minor, for an addition. 0.31.0 went to npm on 1 November 2026 from fff21f5;
this was opened as 0.31.1.

### Added

- **`workspace_studio` webhook endpoint format, with `runAs`**: an endpoint
  that starts a Google Workspace Studio flow. `url` must be the trigger's own
  `https://workspacestudio.googleapis.com/v1/triggers/{id}:fire` address and
  `runAs` the flow owner's email; Deliverd fires it as that person through the
  organisation's Google service account. The Deliverd add-on for Workspace
  Studio registers these itself, so most callers never create one by hand.

## 0.31.0

A minor, for an addition. 0.30.0 went to npm on 1 November 2026 from 91947bc;
this was opened as 0.30.1.

### Added

- **`recommendation` on an approval request**: what your model or decision
  engine recommends (`verdict` `approve` or `reject`, with `summary`,
  `confidence`, `rationale` and `source`), shown to the approver as context.
  Where the organisation has blind review on, a high or critical risk
  request's recommendation is shown only after the approver records their own
  view. `ApprovalData.recommendation` returns it.

## 0.30.0

A minor, for an addition. 0.29.0 went to npm on 28 October 2026 from d1ffe75;
this was opened as 0.29.1.

### Added

- **`context.changed`** in `WebhookEvent`: an opt-in webhook event sent when
  a person confirms or retires knowledge, or a playbook or approved prompt
  goes into force or is retired. It carries what changed and where to fetch
  the file (`agentsMdUrl`, `exportUrl`), for a sync that keeps another tool
  in step, such as a workflow that rewrites `AGENTS.md` in a repository.

## 0.29.0

A minor, for additions. 0.28.0 went to npm on 25 October 2026 from ae62d74;
this was opened as 0.28.1.

### Added

- **Approved prompts**: a playbook of `kind: "prompt"` holds an
  organisation's agreed words for a piece of work, with `{input}`
  placeholders, an owner, a review date and its limitations, versioned and
  approved like any playbook. `deliverd.playbooks.use(id, { inputs })` hands
  out the version in force, filled in, and records the use against the
  version (`UsedPrompt`). `playbooks.draft({ ..., prompt: { text } })`
  drafts one instead of `steps`, and `playbooks.list({ kind: "prompt" })`
  lists them. `PlaybookData` gains `kind` and `prompt`. `list()` now takes
  an options object before the signal.

- **Microsoft Purview in `screen()`**: `purviewCheck({ token, userId, app })`
  asks your organisation's Purview (Microsoft Graph `processContent`) about a
  text before it goes to a model, and `screen(text, { purview })` holds its
  answer beside Deliverd's. The text goes from your machine to Microsoft,
  never to Deliverd; Deliverd is sent only the outcome. A Purview `block`
  denies, on every plan; a `warn` puts it to a person; `audit` holds nothing
  back. `onUnavailable` (`ask` by default) says what happens when Purview
  cannot be reached. `ScreenData.purview` echoes what was sent.
- **`entraAppToken({ tenantId, clientId, clientSecret })`**: a Graph token
  for an app acting as itself, cached until shortly before it expires, for
  `purviewCheck` where there is no signed-in user.

### Fixed

- **`screen()` finds more and flags less**, with the same detectors as
  Deliverd Screen: a private key is redacted whole rather than its first line;
  the user and password in a connection string are a secret rather than part
  of an email address; `.env` credentials are found quoted or not; North
  American phone numbers and IPv6 addresses are found; and versions such as
  `v1.2.3.4`, times and MAC addresses are no longer IP addresses.

## 0.28.0

A minor, for additions. 0.27.0 went to npm on 25 October 2026 from f7e9136;
this was opened as 0.27.1.

### Added

- **`deliverd.knowledge`**: the organisation's knowledge, shared by every
  agent. `search()` ranks confirmed entries by relevance; `propose()` offers a
  fact, convention, decision or known issue for a person to confirm (a secret
  is refused, personal data is said back as `screening`); `get()`, `edit()` a
  proposal, `promoteFinding()` from a task. `exportMarkdown()` and
  `exportJson()` take it anywhere, `import()` brings a Deliverd export or an
  AGENTS.md back, and `agentsMd()` writes an AGENTS.md for a tool that reads
  files. Confirming, rejecting and retiring are a person's, in the app.
- **`deliverd.playbooks`**: jobs written down as steps, each with the rule
  that applies before it acts (`gate`, `approval`, `review`). `draft()`,
  `draftVersion()`, `updateDraft()`, `requestApproval()`, and `start()`, which
  runs the version in force as an objective with a side task per step. A
  person, or an approval, puts a playbook in force; a key never does.
- **`knowledge` and `playbook` on `TaskContext`**: the confirmed knowledge for
  the task, and its playbook step with the call its rule needs. `knowledge.given(taskId)`
  says what a run was given.

## 0.27.0

A minor, for additions. 0.26.0 went to npm on 21 October 2026 from 80475ec;
this was opened as 0.26.1.

### Added

- **`agent` and `model` on approvals, reviews and collections.** Say which
  agent is asking (`{ name, provider, externalId }`, each optional) and the
  model it runs on, on `approve()`, `review()`, `collect()` and their
  `create()`s. The API stores them, puts them in the request's audit event and
  shows them on the request and its project, marked as declared; nothing is
  decided on them. `ApprovalData`, `ReviewData` and `CollectionData` return
  them as `agent` and `model`, null when unsaid. Development mode echoes them.
- **`risk_indicator.breached`** in `WebhookEventName`: an AI risk indicator
  went red for a month, with its figure, limits, owner and a link to the stop
  controls. It never stops anything itself.
- **`audit.event`** in `WebhookEventName`: the opt-in audit stream, one
  delivery per audit log entry with its `chainSeq`, `prevHash` and `rowHash`,
  for a SIEM.

### Fixed

- **Reasons from `deliverd.screen()` read properly**: "2 IP addresses",
  "2 dates of birth" and "1 Irish PPS number", where they said
  "2 IP addresss", "2 date of births" and "1 irish pps number".

## 0.26.0

A minor, for an addition. 0.25.1 went to npm on 15 October 2026 from 4c58d4e;
this was opened as 0.25.2.

### Added

- **Names, from a model you plug in.** `deliverd.screen()` takes
  `detectors`, functions from the text to spans that run on your machine
  beside the patterns, and `spans` already found. A new kind, `person_name`,
  is counted like any other, so a named-entity model can find what patterns
  cannot. The open-source `@deliverd/screen` has adapters for Hugging Face
  token classifiers and Presidio. New types: `DetectedSpan`, `SpanDetector`.

- **`deliverd.governance`, the rest of Compliance Mode**, which REST and MCP
  already had and no SDK did. `aiSystems.list`, `get`, `register`, `update`
  and `recordModelChange` keep the register of AI systems (a model change
  reassesses every task using the system). `checkAuthority({ action })` says
  whether this agent may take an action on its own, only with approval, or
  not at all. `incidents.report`, `get`, `list`, `listPage` and `draftReport`
  record AI incidents and draft the DORA reports a person signs off.
  `frameworks()`, `frameworkMapping()`, `createCustomFramework()`,
  `ictRegister()` and `summary()` read the rest. On tasks, `govern`,
  `updateGovernanceProfile`, `requestControlApproval`, `triggerReassessment`
  and `evidencePack`, on `deliverd.tasks` and the `Task` handle. Business and
  Enterprise; development mode answers `not_in_development_mode`.
- **`deliverd.screen(text, { aiSystemId })`**, the pre-send check: before
  text goes to an AI model, find the email addresses, phone numbers, IBANs,
  card numbers, national identifiers, secrets, special-category data and your
  own terms in it, and ask Deliverd whether that model may receive them. The
  detectors run in the SDK, so only counts by kind are sent, never the text.
  `allow` sends it as it is; `redact` gives `screened.text` with placeholders
  such as `[EMAIL_1]`, and `screened.restore(answer)` puts the values back;
  `ask` waits for a person's approval; `deny` sends nothing. Every paid
  plan; on Free the call is refused with `feature_unavailable`. `screenText`,
  `redact`, `restore` and `summarise` are exported for use on their own.
- **A Mastra adapter** in `@deliverd/sdk/adapters`. Mark tools
  `requireApproval: true` (or pass `requireToolApproval`) as Mastra already
  has you do, and `generateWithDeliverdApprovals(agent, agent.generate(…),
  { deliverd })` turns each call the run suspends on into a Deliverd request:
  approved, it is `agent.approveToolCallGenerate({ runId, toolCallId })`;
  declined, `agent.declineToolCallGenerate({ runId, toolCallId, reason })`,
  so the model reads the person's reason. The run resumes until nothing waits
  on a person. `resolveMastraApproval` does one round and
  `pendingMastraApproval` reads which call a suspended output waits on; a
  tool's own `suspend()`, waiting on data rather than a decision, is left
  alone. No dependency on Mastra: the shapes follow `@mastra/core` 1.78.0's
  type definitions.
- **A Muse Spark adapter** in `@deliverd/sdk/adapters`, for Meta's model on
  the Meta Model API. `runMuseFunctionCalls(resp.output, runTool, { deliverd })`
  asks a person about each Responses API `function_call` and returns the
  `function_call_output` items for the next request; `runMuseToolCalls` does
  the same for a Chat Completions message's `tool_calls`. Only approved calls
  run, with the approver's corrections where `editable` allows them; a
  declined call's result is the person's reason. The shapes are the
  OpenAI-compatible ones `api.meta.ai/v1` serves.

### Changed

- **`WebhookEndpointFormat` takes `"discord"`**: an endpoint that posts each
  event to a Discord channel webhook as an embed with a link button.
- **The source is public.** The package is published from
  [deliverd-dev/deliverd-sdk](https://github.com/deliverd-dev/deliverd-sdk),
  so the npm page's Repository link opens the code rather than a 404, and the
  release carries npm provenance: the commit and the workflow that built it.

## 0.25.1

A patch. 0.25.0 went to npm on 14 October 2026 from e914335. The API is
unchanged.

### Changed

- **The npm page says how to start.** The README opens with the three steps
  from install to a first request: a free account, an API key, the five
  lines. Its links to deliverd.dev, and the homepage and support links in
  `package.json`, carry `utm_source=npm&utm_medium=package&utm_campaign=sdk`,
  so a sign-up from this page is counted against it.
- **`no_api_key` says where an account comes from.** The hint ends with the
  free sign-up link and where the key is made, for the person who installed
  the package before they had either.

## 0.25.0

A minor, for an addition. 0.24.1 went to npm on 14 October 2026 from ae28b1c;
this was opened as 0.24.2.

### Added

- **The release a run tested** (`EvidenceRun.release`, or `release` beside
  `results`, a `report` or a `pull` in `SubmitEvidenceInput`): any of
  `provider`, `model`, `modelVersion`, `promptHash` and `guardrailsHash` —
  digests, never the text, as `deliverd governance release` records them.
  Evidence that names a release other than the one the AI system now runs
  does not count towards a control, so results of an old prompt cannot open
  the gate for a new one. Evidence that names none counts as before.
- **`otherRelease`** on a governed task's controls (how many pieces of
  evidence tested another release) and on each piece of evidence (how its
  release differs, in a sentence).

## 0.24.1

A patch. 0.24.0 went to npm on 14 October 2026 from 75da897, and the working
version has to be one the registry has not served. The code is unchanged.

### Fixed

- **The npm page's links open.** The homepage is the SDK's documentation,
  <https://deliverd.dev/docs/developers/sdk>, not an address that redirects
  there; issues go to <https://deliverd.dev/contact>, not to a repository
  nobody outside it can open; and the README's MCP link is
  <https://deliverd.dev/docs/developers/mcp>, not a page that asks a reader to
  sign in.

## 0.24.0

A minor, for an addition. 0.23.0 went to npm on 14 October 2026 from 9aa2d17;
this was opened as 0.23.1.

### Added

- **Weave as a pull source** (`EvidencePull.source: "weave"`): name an
  evaluation in the W&B project the organisation connected — the name its
  `Evaluation` was given or its run's, `{ source: "weave", experiment:
  "credit-memo-v12" }`, or the run's call id — and the server reads what its
  newest finished run returned with the organisation's key, mapped as a report
  sent as the dict `evaluate()` returns is, so one threshold meets either.
  Each case whose model or scorer raised is listed with a link to it. An owner
  or an administrator connects Weave in Admin → Integrations.

## 0.23.0

A minor, for an addition. 0.22.0 went to npm on 14 October 2026 from 5bdd3a4;
this was opened as 0.22.1.

### Added

- **Braintrust as a pull source** (`EvidencePull.source: "braintrust"`): name
  an experiment in the project the organisation connected in Braintrust —
  `{ source: "braintrust", experiment: "credit-memo-v12" }`, or its id — and
  the server reads Braintrust's summary of its scores with the organisation's
  key, mapped as a report sent with `braintrust eval --jsonl` is, so one
  threshold meets either. Each case that errored is listed with a link to
  it. An owner or an administrator connects Braintrust in Admin →
  Integrations.

## 0.22.0

A minor, for an addition. 0.21.0 went to npm on 14 October 2026 from fdba5f5;
this was opened as 0.21.1.

### Added

- **LangSmith as a pull source** (`EvidencePull.source: "langsmith"`): name an
  experiment in the organisation's connected LangSmith —
  `{ source: "langsmith", experiment: "credit-memo-v12" }`, its name or the
  prefix `evaluate()` was given, or `experimentId` — and the server reads its
  scores with the organisation's key, in the workspace it was connected for.
  Each evaluator becomes one result under its own key, and each run that
  failed is listed with a link to it. An owner or an administrator connects
  LangSmith in Admin → Integrations.

## 0.21.0

A minor, for an addition. 0.20.0 went to npm on 14 October 2026 from 0ff304d;
this was opened as 0.20.1.

### Added

- **An organisation's default thresholds on each governance control**
  (`GovernanceControl.thresholdsSource`, `GovernanceControl.defaultThresholds`).
  An owner or an administrator sets a default bar for an evidence control in
  Admin → Agent governance → Frameworks, and every governed task whose control
  has no thresholds of its own is judged against it. `thresholds` is now the
  bar that applies, `thresholdsSource` says whose it is (`task` or
  `organisation`), and `defaultThresholds` is the organisation's default
  whether or not the task has its own. A person sets both; no key does.

## 0.20.0

A minor, for an addition. 0.19.0 went to npm on 13 October 2026 from c055960;
this was opened as 0.19.1.

### Added

- **`pull` on `tasks.submitEvidence` and `task.submitEvidence`**
  (`EvidencePull`): name an experiment in the organisation's connected
  Langfuse — `{ source: "langfuse", experiment: "credit-memo-v12" }`, or
  `experimentId`, and `since` — instead of sending `results` or a `report`.
  The server reads it with the organisation's keys, which the caller never
  holds; an owner or an administrator connects Langfuse in Admin →
  Integrations. Each score becomes one result under its own name, and each
  failed item is listed with a link to its trace.

## 0.19.0

A minor, for an addition. 0.18.0 went to npm on 13 October 2026 from 3e504e2;
this was opened as 0.18.1.

### Added

- **`criticalFunction` on the governance profile** (`GovernanceProfileInput`,
  and so `Governance.profile`): whether the work supports a critical or
  important function under DORA (Art. 3(22)) — `true`, `false`, or `null`
  until classified, when production use stands in. DORA 2026.10.1 asks for a
  continuity policy, advanced testing, an exit strategy and the Art. 30(3)
  contract terms only of critical work. Set it when you govern a task; an
  agent may raise it to `true`, and only a person lowers or clears it.

## 0.18.0

A minor, for a removal. 0.17.0 went to npm on 13 October 2026 from 29fa0bb;
this was opened as 0.17.1.

### Removed

- **`tasks.setThresholds` and `task.setThresholds`.** Thresholds are set by a
  person, on the task's page in the app, and no key sets them — an agent's,
  or a person's own, which an agent may be holding — because whatever submits
  the results must not also decide what passes. The server refused the call
  to every key, so it never worked; the route behind it is gone too. Reading
  a control's `thresholds` and `scores` is unchanged.

## 0.17.0

A minor: Compliance Mode on tasks, with scored evidence. 0.16.0 went to npm on
12 October 2026 from 8d8877b; this was opened as 0.16.1 and renamed when the
surface grew.

### Added

- **`tasks.governance(id)`** — a governed task's controls (with their
  `thresholds` and `scores`), evidence, readiness and gate.
- **`tasks.submitEvidence(id, input)`** — evidence for the controls it speaks
  to: a link, what a run measured as `results`, or a tool's own `report`
  (`promptfoo`, `inspect`, `garak`, `weave`, `braintrust`, `junit` or
  `deliverd`), read by the server. A control with thresholds is met only when
  its newest scored evidence meets them.
- **`tasks.checkGovernanceGate(id, { action? })`** — `allowed`, what is
  missing, what blocks it, and the `scores` of each control with thresholds.
- **`tasks.setThresholds(id, control, thresholds | null)`** — what a control's
  scored evidence must meet. A person's key only; an agent's is refused with
  `not_permitted`.
- The same four on a `Task`, and the types: `EvidenceResult`, `EvidenceRun`,
  `EvidenceReport`, `SubmitEvidenceInput`, `ControlThresholds`, `Governance`,
  `GovernanceGateCheck` and the rest.

## 0.16.0

A minor: a share can let its audience comment. 0.15.0 went to npm on 9
October 2026 from 6d6ba5e; this was opened as 0.15.1 and renamed when the
surface grew.

### Added

- **`reports.share(idOrSlug, audience, { capability })`** — `"view"` (the
  default) or `"comment"`, sent as `capability` on
  `POST /reports/{idOrSlug}/share`. Leave it out and the request is the same
  as before.
- The shapes: `ShareOptions` and `ShareCapability`.

### Worth knowing

- "Can manage", which lets someone share a report on, is not offered: it is a
  person's decision, made in the app, and the API refuses it from a key.
- A signal passed third, `share(id, audience, signal)`, still works.

## 0.15.0

A minor: an approver decides inside your product, and an organisation's
webhook endpoints are managed from code. 0.14.0 went to npm on 8 October
2026 from 87414b1; this was opened as 0.14.1 and renamed when the surface
grew.

### Added

- **`approvals.createSession(approvalId, { approver, mode, origin, returnUrl, expiresIn })`**
  — a decision session: a page on which one approver decides one request.
  `mode: "hosted"` returns a `url` to send them to, and `returnUrl` brings
  them back with `deliverd_session` and `deliverd_decision` added.
  `mode: "embedded"` returns a `clientSecret` to mount with
  `Deliverd.mountDecision` from `https://deliverd.dev/elements/v1.js`, framed
  only by `origin`. `url` and `clientSecret` are returned once. Neither
  decides anything: the approver signs in, or confirms a code sent to their
  own address, first.
- **`decisionSessions.get(id)` and `decisionSessions.expire(id)`** — where a
  session stands (`open`, `verified`, `complete`, `expired`, with the
  approver's decision) and ending one early.
- **`ListApprovalsInput.approver`** — `approvals.list({ approver, status: "pending" })`
  is one person's inbox: a member's id or email, or an admitted guest's email.
- **`deliverd.webhookEndpoints`**, over `/api/v1/webhook-endpoints`:
  `list()` / `listPage()`, `create()`, `get()`, `update()`, `delete()` and
  `test()`. `create()` returns the endpoint with its signing `secret` — the
  only call that ever does. `test()` sends one event now and returns what the
  endpoint answered.
- The shapes: `WebhookEndpoint`, `CreatedWebhookEndpoint` (with `secret`),
  `WebhookTestResult`, `WebhookEndpointFormat`, and the inputs
  `CreateWebhookEndpointInput`, `UpdateWebhookEndpointInput`,
  `TestWebhookEndpointInput` and `ListWebhookEndpointsInput`.
- The `WebhookEndpoints` class.

### Worth knowing

- Every webhook endpoint call needs the `webhooks:manage` scope **and** a key
  held by an owner or an administrator, checked on every call
  (`not_permitted` otherwise). An agent key is refused, reads included
  (`agent_not_permitted`). A key issued before the scope existed does not
  have it: reissue it.
- Development mode simulates neither decision sessions nor webhook endpoints:
  they answer `not_in_development_mode`.
- No new webhook events.

## 0.14.0

A minor: a task keeps its reports.

### Added

- `taskId` on `PublishReportInput` and `UpdateReportInput`: the task (an
  objective or a side task) a report is written for. It is then listed on the
  task and returned in its context. A later publish naming another task moves
  it there; leaving `taskId` out keeps it where it is. Naming a task needs
  `tasks:read` on the key, and the Tasks feature on the plan
  (`feature_unavailable` otherwise).
- `flowId` on `PublishReportInput`, which the API has accepted since flows
  shipped and the type could not send.
- `reports` on `TaskContext`, typed as `TaskContextReport` (`id`, `title`,
  `url`, `version`, `publishedAt`): up to ten live reports published for the
  task, newest first. Empty in development mode, which publishes nothing.
- `taskId` on `ReportData`.

## 0.13.0

A minor: Compliance Mode.

### Added

- `governance` on `CreateTaskInput`, typed as `GovernanceProfileInput`, to
  govern an objective from the start: the AI system, purpose, owners, risk,
  data classification and oversight. Business and Enterprise only; other
  plans are refused with `feature_unavailable`.

## 0.12.0

A minor: Task Graph. What the work is for, kept apart from the conversation
doing it.

### Added

- **`deliverd.tasks`**: `create()` (an objective; with `externalId`, an open
  one you already started comes back instead, `resumed: true`), `get()`,
  `list()` / `listPage()`, `context()`, `graph()`, `update()`,
  `createSideTask()`, `addFinding()`, `requestDecisionApproval()`,
  `complete()`, `apply()`, `reopen()`, `cancel()` and `link()`.
- **`Task`**, the handle those return: the same calls without the id, plus
  `refresh()`, and `active`, `completed`, `cancelled`, `isSideTask` and
  `resumed` to branch on.
- The shapes: `TaskData`, `TaskState`, `TaskStatePatch`, `TaskSnapshot`,
  `TaskResult`, `TaskNode`, `TaskFinding`, `TaskContext`, `TaskGraph`,
  `AppliedSideTask`, `DecisionApproval`, `TaskLinkResult` and their parts,
  and an input type for each call.
- Development mode serves the Task Graph offline, except
  `requestDecisionApproval()`, which needs the real API.
- Errors for the Task Graph's refusals (`version_conflict`, `not_completed`,
  `already_applied`) carry a `hint` naming the call that comes next.
- Webhook event names `task.completed`, `task.blocked` and
  `side_task.completed`. The last two reach only an endpoint that names them.

### Worth knowing

- A decision recorded as a finding is a suggestion until a person confirms
  it. `requestDecisionApproval()` is how one is put to somebody; it needs the
  `approvals:write` scope as well as `tasks:write`.
- Only a person changes what a task is for: `update({ objective })` from an
  agent is refused. Record the change you propose as a finding.
- No new webhook events.

## 0.11.1

No change to the API: the same surface as 0.11.0, republished from 82161f5.

## 0.11.0

A minor: agent governance. A gate's answer becomes a scoped permission, and
what an agent does with it is recorded.

### Added

- **The scope of the act.** `CreateGateInput` takes `destination`,
  `classification`, `risk` and `artifact` (a Deliverd report version, or the
  sha256 of a file you hold). An approval covers exactly that scope and nothing
  else. Also `description`, `agent` (who you are when you ask through a
  person's connector), `execution` (the run it belongs to, found by its id or
  started), `supersedesGateId` (the request this revises after a person asked
  for changes), `callbackUrl` and `metadata`.
- **`canExecute`** on `GateData` and `Gate`: whether you may act on it *now* —
  authorised, inside its window, with a use left, not revoked. Branch on this
  rather than `allowed`. With it, `decision` (`ALLOW`, `APPROVAL_REQUIRED`,
  `REVIEW_REQUIRED`, `DENY`), `blockedBecause`, `scope`, `authorisation`
  (`validUntil`, `maxUses`, `usesRemaining`), `actionId`, `agentId`, `flowId`,
  `supersedesGateId`, `description`, `requestedBy`, `createdAt`, and on a
  single read `executions`.
- **`deliverd.gates.check()`**, the same call as `create()` named for what it
  does; **`recordExecution()`**, **`cancel()`**, **`release()`** and
  **`evidence()`**, and `Gate#recordExecution()` / `Gate#cancel()`.
- Statuses `changes_requested`, `revoked` and `used` on a gate, and
  `changes_requested` on an approval.
- Webhook and callback events: `approval.changes_requested`, and a gate's
  whole life — `gate.created`, `gate.approved`, `gate.rejected`,
  `gate.changes_requested`, `gate.expired`, `gate.cancelled`, `gate.revoked`,
  `gate.executed`. The gate events are sent only to an endpoint that names them.

### Fixed

- The timeout message from `Gate#wait()` named an input field called `action`
  where it meant the action id.

### Worth knowing

- `canExecute: true` is your organisation's authorisation only. The platform
  your agent runs on may still require its user's confirmation, or refuse.
- Reporting execution spends a use. A different artifact hash is refused as
  `approval_invalidated`; a different destination as `destination_mismatch`.

## 0.10.0

A minor: approvals and gate results gain `concerns`.

### Added

- **`concerns`** on `ApprovalData` and `GateData`: what the organisation's
  ethics rules asked whoever decides to weigh, as `{ principle, rule, concern }`,
  as the rules read when the request was made. Empty when nothing matched.

### Worth knowing

- A request with concerns is approved with a written reason, and never from
  the sign-in-free link in an approval email. Expect it to take longer.
- At the gate, a concern turns a policy's `allow` into a person. A refusal by
  an ethics rule is a `denied` whose `reason` is the rule's concern.

## 0.9.0

A minor: callbacks, framework adapters and approve-with-changes add to the public surface.

### Added

- **Be called back instead of polling.** `CreateApprovalInput`,
  `CreateReviewInput` and `CreateCollectionInput` take `callbackUrl`. When a
  person answers, Deliverd POSTs the outcome there, signed, and retries if
  your endpoint is down. The handle `create()` returns carries
  `callbackSecret`, handed over once; keep it with whatever receives the
  callback.
- **`constructCallback(callbackSecret, rawBody, signature)`**, also as
  `deliverd.webhooks.constructCallback`, verifies and parses one into a
  `CallbackEnvelope` (`event`, `sentAt`, `requestType`, `requestId`, `data`).
  `approval.question` means the approver asked something and is waiting on
  your answer; every other event is the request settling.
- **`@deliverd/sdk/adapters`: a person approves tool calls inside the agent
  framework you already use.** No new dependencies; each adapter matches its
  framework's own approval hook.
  - Claude Agent SDK: `canUseTool: deliverdCanUseTool({ deliverd, when })`.
  - Vercel AI SDK: `toolApproval: deliverdToolApproval({ deliverd, when })`.
  - OpenAI Agents SDK: `runWithDeliverdApprovals((input) => run(agent, input), input, { deliverd })`,
    or `resolveInterruptions(result, { deliverd })` for a loop you own.
  - LangGraph: `approveInGraph(deliverd, { interrupt, threadId, step, title, callbackUrl })`
    pauses the graph, and `resumeFromCallback(envelope)` says which thread to
    resume when the callback lands. The decision is read from Deliverd, never
    from the resume value, so a stray resume cannot approve anything.

  Each tool call is one request, keyed by its call id, so a retried call does
  not ask twice. A decline reaches the model as the person's reason; a
  timeout is a decline, not a crash.
- **Approve with changes.** `approve()` and `approvals.create()` take `input`
  — the arguments you will run with — and `editableFields`, the ones a person
  may correct. The approver sees the values and can change those fields before
  approving; the `Decision` carries `input`, what to run with, and `changes`,
  what they changed. `input` is null for anything but an approval, so run with
  `decision.input`, never with what you proposed. A gate's approval offers the
  fields its action registered as editable, and `GateDecision.input` is the
  corrected input, with `changes` beside it. Development mode applies
  `edits` from its options, so the path runs offline.

### Not changed

`wait()` still polls. A callback is for code that should not hold a process
open while a person decides: a serverless function, a durable workflow.

## 0.8.2

A patch, and it has to be one: nothing was added to the public surface. No new
export, no new method, no change to `DeliverdError` or to the four predicates
you branch on. What changed is what the errors *say* — ten codes that used to
arrive as the server's sentence and no next step now carry one.

### Changed

- **The gate and its policy explain themselves.** `unknown_action`,
  `invalid_input`, `invalid_rules`, `duplicate` and `superseded` had no entry
  at all: the newest surface in the API and the one a reader is least likely
  to recognise. The first two are met through `gate()`; the last three come
  from authoring policy, which no namespace covers, so you reach them through
  `deliverd.http`.

- **Five 404s say which kind of "not there" they mean.** `not_found`,
  `agent_not_found`, `upload_not_found`, `question_not_found` and
  `quote_not_found`. Two of these carry a fact the server's message cannot,
  and they are the reason this entry is worth reading:

  - **A 404 is also what this API says when the thing exists and is not
    yours.** It does not say which, deliberately — saying would tell you
    whether the id exists for somebody else. So "it was deleted" is a guess,
    and a retry cannot turn it into anything else.

  - **A publish consumes the bundle it reads.** `upload_not_found` is what a
    *second* publish with the same `uploadId` gets, which usually means the
    first one worked. Look at the report before uploading again, or you will
    publish it twice.

- **`insufficient_scope` says the part that stops a wasted retry:** nothing is
  wrong with the credential, so replacing it with another carrying the same
  scopes fails identically. The key has to be reissued with the scope named.

### Not changed

`auth_error`'s hint is back to what it was in 0.8.1 after briefly carrying
scope advice in development. A missing scope is `insufficient_scope`, which
the API has answered separately since 21 September 2026; before that the two
shared a code, so an older server answers `auth_error` for both and the
credential hint is the right one to read.

## 0.8.1

No change any caller can see. The two tarballs were downloaded from npm and
diffed: 0.8.1 differs from 0.8.0 in `src/released.ts` and in the version field
of `package.json`, and in nothing else. It is the ledger that records 0.8.0,
published.

It has an entry because it exists. A version on the registry with no line here
is how this changelog started disagreeing with npm in the first place, and
"nothing changed" is a fact worth being able to look up — somebody comparing
0.8.0 with 0.8.1 should find out in one place that the answer is nothing,
rather than diffing two tarballs to prove it.

## 0.8.0

A minor, not a patch: `gate()` and its namespace are new API, and everything
you wrote against 0.7.1 still compiles.

### Added

- **`gate()`** — ask whether to act, before acting. The other five primitives
  ask a named person something; this one asks your **organisation's policy**
  whether the action may happen at all, and the answer comes from rules an
  administrator wrote and your code does not see.

  ```ts
  const decision = await deliverd.gate({
    action: "finance.refund",
    externalId: `refund:${order.id}`,
    input: { customer_id: order.customerId, amount: 1240, currency: "GBP" },
  });
  if (!decision.allowed) return;
  await stripe.refunds.create(decision.input);
  ```

  Three answers, one field to branch on: a rule permitted it, a rule refused it
  (`reason` and `rule` say which — do not retry it under another name), or no
  rule settled it and a person was asked, in which case `gate()` waited for
  them. `wait: false` returns as soon as the decision is raised.

  **Execute with `decision.input`, not the object you passed.** It is what the
  action's schema validated and what an approver actually saw. Passing your
  original works right up until somebody edits a value before approving, and
  then it spends an approval for £1200 on a refund of £1240.

  **`externalId` is required**, which no other call here is. A random
  per-attempt idempotency key guards a retried *request*; this guards a retried
  *decision*. A crashed agent re-running its refund step must re-read the
  answer it already got rather than ask a second person about the same money —
  and no id this library could invent would know which two calls are the same
  attempt. A retry with the same id returns the same decision, `reused: true`.

- **`deliverd.gates`** — `create()` and `get()`, plus the `Gate` handle with
  `wait()`, `refresh()` and `toDecision()`, for work that resumes on a webhook
  rather than inside the call.

- **`CreateGateInput`, `GateData`, `GateDecision`, `GateStatus`,
  `GateOutcomeName`, `GateOptions`, `GateWaitOptions`** and the `gate.denied`
  webhook event.

- **`denied` as a development outcome.** `DELIVERD_DEV_OUTCOME=denied`
  rehearses a *policy* refusal — the one ending nothing else here can have, and
  the branch agents most often forget to write. The other four mean what they
  always did, and `denied` on an approval is treated as `rejected`.

## 0.7.1

Behaviour only. Nothing was added, removed or renamed, so nothing you wrote
against 0.7.0 changes.

### Fixed

- **A `501 Not Implemented` is no longer retried.** It was asked three times,
  with backoff, before the error reached you — so a call the server does not
  implement took about two and a half seconds to say so. "Not implemented" is
  a fact about the server rather than about this moment, which is the same
  argument that has always excluded 4xx.

  The Python SDK fixed this months ago and the fix was never carried back
  here. It was found by a new shared table — `packages/conformance/cases.json`
  in the Deliverd repository — that both SDKs' test suites now read, so a
  retry policy that differs between the two languages fails in whichever one
  is wrong. This is the first thing it caught, on its first run.

  429 and every other 5xx retry exactly as before.

## 0.7.0

Everything below shipped in the repository between 0.6.2 and now, under a
version number npm had already served — so if you are on 0.6.2, you have none
of it. Fifty-four additions to the public surface and nothing removed, so
nothing you wrote against 0.6.2 stops compiling.

### One correction worth reading first

**`decidedBy` is now a person's name, not their user id.**

It was documented as the decider and returned a uuid, so the flagship call
handed you a key you could not log or put in a message without a second lookup.
Every other primitive already named the person — a review verdict's `by`, a
collection reply's `respondent` — and `requestedBy` on the same approval object
was already a label.

```ts
const decision = await deliverd.approve({ title: "Refund £1,240" });

decision.decidedBy;    // was "8f3c…-…"   →  now "Sarah Chen"
decision.decidedById;  // new             →  "8f3c…-…"
```

**If you compared `decidedBy` to a user id, read `decidedById` instead.** The
same change applies to `ApprovalData`, the webhook payload and development
mode, which previously settled to an email-shaped string and so taught an
offline loop a shape production never delivered.

### Added

- **`decidedById`** on `Decision` and `ApprovalData` — see above.
- **`deliverd.schedules`** — create, update and delete a recurring publish.
  Read-only before this.
- **Analytics** — `reports.analytics(id)` and `reports.orgAnalytics()`, with
  `ReportAnalytics` and `OrgAnalytics`. The half worth having is
  `inactiveReports`: the live reports nobody has opened, which no per-report
  call can surface because it is an absence.
  *These endpoints returned zeros for every caller until the server fix that
  shipped alongside this — if you built on those figures, you built on zeros.*
- **`comments.open()`** — every open thread across the organisation, with
  `OpenThread`. "Is anything waiting on me?" without naming a report first.
- **`reports.send()`** — up to fifty addresses and a covering note, with
  `SendResult`. `alreadyHadAccess` names the recipients who could already open
  it and were emailed again anyway, which is the point when somebody says they
  never got the first one.
- **`cursor` on every list input**, completing the paging convention: a `limit`
  means one page, no `limit` means all of them.
- **`approval.escalated`** webhook event. A request nobody answers now reaches
  more people — a standing rule can hold its approvers back and bring them in
  after a deadline, and anybody already asked can bring somebody in by hand.
  Escalation only ever widens.

### Fixed

- `reports.archive(id, false)` archived the report. The route ignored its body
  while the SDK had been sending `{ archived: false }` since it shipped.
- `reports.rollback()` could not succeed at all — the route accepted only
  `versionId` while the SDK sent `{ version }`.
- OAuth (`dlvo_`) access tokens now reach the REST API. Completing a consent
  and then getting "Invalid API key format" from all forty-eight routes was
  the whole flow failing at the last step.

### Note

Requests are idempotent across the client's own retries, and
`idempotencyKey` is accepted if you want to own the key. A POST that arrived
and lost its response on the way back is no longer a second approval request
with two people asked to authorise one act.

---

## 0.6.2 and earlier

Not recorded here. This changelog starts where the release ledger does — see
`src/released.ts` for why reconstructing them would be a guess dressed as a
fact.

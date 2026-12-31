# Changelog

> **Now published from a public repository. From 0.19.0, `deliverd` is built and released from [deliverd-dev/deliverd-sdk](https://github.com/deliverd-dev/deliverd-sdk), Deliverd's public SDK repository, by GitHub Actions with PyPI's trusted publishing, so each release carries provenance linking it to the commit and workflow that built it. Versions up to 0.18.1 were published from a private repository under a single developer's account. Deliverd is growing, and as a company that supports open source it no longer made sense to keep it there: the source is now public, under the MIT licence. If PyPI shows a change of provenance or source repository at 0.19.0, this is why.**

## 0.37.0

A minor, for an addition. 0.36.0 went to PyPI on 12 December 2026 from
deliverd-sdk 2ec4c6d; this was opened as 0.36.1.

### Added

- **Microsoft's Agent Governance Toolkit.** `DeliverdApproval` in
  `deliverd.adapters.agent_governance` is the toolkit's approval handler
  (`request_approval`) and its action-bound approval transport
  (`request_decision`): a `require_approval` rule reaches a person through
  Deliverd, with the toolkit's request id, action digest, policy version and
  approval chain on the request, and the answer comes back as the toolkit's
  own `ApprovalDecision`. Operations mapped with `actions=` go to a
  registered action's gate, and its decision token is verified before the
  toolkit is told yes. `send_toolkit_audit` sends the toolkit's audit log to
  Records, where its hash chain is checked. For organisations with the
  toolkit link switched on.
- **Agno.** `deliverd.adapters.agno.run_with_deliverd_approvals(agent, input,
  deliverd)` runs an Agno agent or team and answers every call it pauses on
  for confirmation (`@tool(requires_confirmation=True)`) through Deliverd:
  approved calls are confirmed, declined ones rejected with the reason in
  `confirmation_note` for the model, and the run continues with
  `continue_run`. `answer_requirements()` does one round for a loop you own;
  both have async twins. Each call is keyed `agno:<run_id>:<tool_call_id>`.
- **smolagents** (`deliverd.adapters.smolagents`). `deliverd_tools(tools,
  deliverd, ...)` wraps tools so each call waits for a person and a refusal
  raises `ToolNotApproved`, stopping the code block; `approve_code_actions(agent,
  deliverd, ...)` has a person approve each `CodeAgent` code block before any
  executor, sandboxed or not, runs it.
- **DSPy** (`deliverd.adapters.dspy`). `deliverd_tools(tools, deliverd, ...)`
  returns `dspy.Tool`s with the same name, description and schema that ask
  first and return why a call did not run, for `ReAct`'s observation
  (`on_refusal="raise"` to raise instead). Async tools get async wrappers.
- **Browser Use** (`deliverd.adapters.browser_use`). `@deliverd_action(deliverd,
  ...)` under `@tools.action(...)` makes a custom action wait for a person;
  `add_ask_a_person(tools, deliverd)` registers an action the agent calls
  before a step it cannot undo, with the instructions for
  `extend_system_message`.
- **LiveKit Agents** (`deliverd.adapters.livekit`). `@deliverd_approval(deliverd,
  ...)` under `@function_tool()` asks a person, tells the model to keep the
  caller informed with `RunContext.update` while they decide, and raises
  `ToolError` with the reason on a no. Keyed `livekit:<call_id>`.

## 0.36.0

A minor, for an addition. 0.35.0 went to PyPI on 11 December 2026 from
deliverd-sdk 63dea26.

### Added

- **Who the agent acts for.** `deliverd.chain.delegate(sub_agent_id)` gets a
  token for a sub-agent you start, `deliverd.chain.act_for(person_token)` a
  token that names the person you act for (their OAuth token or a start code
  they made), and `deliverd.chain.chain_token(audience)` a signed chain token
  for a service you call. For organisations with the agent chain.
- **Stated or estimated.** `sources=` on `approve()` and
  `approvals.create()` says which values of `input` the agent took from what
  it read (`"stated"`) and which it worked out (`"estimated"`). The approver
  sees the mark next to each value, and `ApprovalData.sources` returns it.

## 0.35.0

A minor, for an addition. 0.34.0 went to PyPI on 8 December 2026 from
deliverd-sdk 0e55c0c.

### Added

- **The run view.** A run (a flow) can say what it is doing, one step at a
  time, so the people who look after the agent watch it live in Deliverd:
  `flow.step(key, title, status=..., metric=..., writes=...)`, or a block as
  one step with `with flow.track("baseline", "Baseline") as step:`, recorded
  running, then done with how long it took, or failed if it raises. Names and
  numbers only. A step that cannot be recorded never stops the work.
- **`track_node`** in `deliverd.adapters.langgraph`: wrap a LangGraph node and
  each run of it is a step, under the node's name.

## 0.34.0

A minor, for an addition. 0.33.0 went to PyPI on 23 November 2026 from
deliverd-sdk 463d688; this was opened as 0.33.1.

### Added

- **LangGraph and Deep Agents adapter.** `deliverd.adapters.langgraph` is the
  Python twin of `approveInGraph`: `approve_in_graph` (and
  `approve_in_graph_async`) pauses a node with LangGraph's `interrupt` until a
  person decides, keyed by `langgraph:<thread>:<step>` so a resumed node never
  asks twice, and `resume_from_callback` turns a verified callback into the
  thread and value to resume with. `answer_interrupts` (and
  `answer_interrupts_async`) answers the tool calls held by
  `HumanInTheLoopMiddleware`, which Deep Agents uses for `interrupt_on`: one
  request per call, and the `Command(resume=...)` value back, with `approve`
  or `reject` and a reason the model can act on. A call approved only with
  changes is rejected, and a failure to ask raises.

## 0.33.0

A minor, for an addition. 0.32.1 went to PyPI on 23 November 2026 from
deliverd-sdk a38de2d; this was opened as 0.32.2.

### Added

- **OpenAI Agents SDK and Claude Agent SDK adapters** (#398).
  `deliverd.adapters.openai_agents` answers the run's approval interruptions
  for `@function_tool(needs_approval=True)` (`run_with_deliverd_approvals`,
  `resolve_interruptions`), and `deliverd.adapters.claude_agent_sdk` gives a
  `can_use_tool` callback (`deliverd_can_use_tool`) that holds a call until a
  person decides.

- **OAuth for agents.** An agent can sign in with short-lived access tokens
  instead of sending a key on every request. Pass `oauth=AgentOAuth(...)`, or
  set `DELIVERD_CLIENT_ID` with `DELIVERD_CLIENT_SECRET` or
  `DELIVERD_PRIVATE_KEY`, and leave the API key unset:

  ```python
  from deliverd import AgentOAuth, Deliverd

  deliverd = Deliverd(oauth=AgentOAuth(client_id="dlvac_…", client_secret="dlvacs_…"))
  ```

  The SDK gets a token from `/api/oauth/token` with the client credentials
  grant, caches it, renews it a minute before it runs out, and renews once if
  the API refuses it. A client can sign with its own private key instead of a
  secret (`private_key=`, RSA, EC P-256 or Ed25519; needs
  `pip install cryptography`). `AgentOAuth(subject_token=...)` exchanges a
  platform's own token instead: Microsoft Entra Agent ID, an Azure managed
  identity, AWS, Google Cloud, GitHub Actions, Kubernetes. Create the client
  under Agents → Agents → the agent → OAuth. A key, when one is set, is used
  exactly as before.

## 0.32.1

A patch. 0.32.0 went to PyPI on 22 November 2026 from deliverd-sdk 0c7c28f.

### Fixed

- **Microsoft Purview now applies its DLP rules to your app.** `purview_check()`
  computes the app's protection scope first
  (`protectionScopes/compute`, once an hour) and sends its ETag with each
  `processContent` call, as Microsoft requires; without it Purview answered
  with no actions even when a rule matched. When Purview says the policy
  changed, it computes again and asks once more. Add the Graph permission
  `ProtectionScopes.Compute.All` (or `.User`) beside `Content.Process.All`; if
  it is missing, the text is still asked about as before and compute is tried
  again after 15 minutes. Tested against a real DLP policy in a Microsoft 365
  E5 tenant: a card number with its expiry was blocked.

## 0.32.0

A minor, for an addition. 0.31.1 went to PyPI on 21 November 2026 from
deliverd-sdk 4e3f0f4; this was opened as 0.31.2.

### Added

- **`knowledge.flag()`: say an entry did not hold without rewriting it.**
  `reason` is `wrong`, `out_of_date`, `incomplete`, `conflicts` or `missing`
  (no `entry_id`); `note` says what you saw, with an optional `suggestion` and
  `evidence_url`. The entry is unchanged until a person revises it, retires it
  or dismisses the flag.
- **`knowledge.list_flags()`**, open unless `status` says otherwise, paged
  with `next_cursor`: what a curator agent reads before proposing revisions.
- **`answers_flag_ids` on `knowledge.propose()`**: the flags a revision
  answers, closed when a person confirms it.
- **`open_flags` on confirmed entries** from `search()` and `get()`.
- **`knowledge.import_okf()`**: bring in an Open Knowledge Format v0.3 bundle,
  as `{path: text}` files or zipped bytes. Every concept arrives as a
  proposal, with the bundle's own trust said in its source label.
  `ImportedKnowledge.format` says how the input was read.

## 0.31.1

A patch. 0.31.0 went to PyPI on 21 November 2026 from deliverd-sdk 1a08335.

### Added

- **Development mode says where a real person comes in.** After the first
  simulated approval in a process, one line points to a free account
  (`DEVELOPMENT_SIGN_UP_URL`, tagged `utm_source=devmode`). Once per process, never when
  `CI` is set, and off with `DELIVERD_DEV_HINT=0` or when logging is off.

## 0.31.0

A minor, for an addition. 0.30.0 went to PyPI on 19 November 2026 from
deliverd-sdk 3b8fbb7; this was opened as 0.30.1.

### Added

- **`deliverd.events`: be told instead of asking.** Deliverd speaks MCP Events
  (SEP-3415) on `/api/mcp/v2`, and the same log over REST.
  `events.wait_for_decision(approval_id=...)` (or `gate_id=`) waits on one
  cursor for `approval.decided` / `gate.decided`, and falls back to reading
  the request on a server without events. `events.watch(name)` yields every
  matching event; `events.poll()` and `events.list()` are the single calls.
  `approval.wait()` is unchanged.
- **Two webhook events, opt-in:** `screen.held` and `drift.detected`.

## 0.30.0

A minor, for an addition. 0.29.0 went to PyPI on 15 November 2026 from
deliverd-sdk 4790106; this was opened as 0.29.1.

### Added

- **`gate()` chooses what happens when Deliverd cannot be reached.**
  `on_unavailable="deny"` or `"allow"` per call answers a network failure or a
  5xx on the first check with a refusal or a yes, marked `unavailable=True`,
  with an empty id and no decision token. The default stays `"throw"`. A 4xx
  is never answered this way, and neither is a wait for a person who is
  already deciding. The async client takes the same arguments.
- **`model` and `traceparent` on a gate check**, on `gate()` and
  `gates.create()`. Name the model doing the work, and the register record
  shows a model it does not hold. Pass the W3C `traceparent`, and where the
  organisation sends decisions to its own OpenTelemetry collector, the
  decision's span joins your trace.

## 0.29.0

A minor, for an addition. 0.28.1 went to PyPI on 15 November 2026 from
deliverd-sdk 2c0a749; this was opened as 0.28.2.

### Added

- **`deliverd.ledgers`: Xero and QuickBooks Online.** `classify_ledger_tool(ledger, tool, args)`
  reads one tool call to Xero's MCP server or agent toolkit, or to Intuit's
  QuickBooks MCP server, and returns the finance action it is (approve a bill,
  record a payment, post a journal, change a supplier's bank details...) with
  the amount, currency, counterparty and reference read from the call, or
  `None` for a read. Pass it to `gates.check` before the call runs. The same
  map as `@deliverd/sdk`'s `classifyLedgerTool`, held to it by shared cases.

## 0.28.1

A patch. 0.28.0 went to PyPI on 15 November 2026 from deliverd-sdk b6a2c34.

### Changed

- **`Deliverd.screen()` finds more identifiers**, the same as Deliverd Screen
  0.2.0 for Python: US ITINs, Canadian SINs, French NIRs, Spanish DNI/NIE
  numbers, Italian fiscal codes, Dutch BSNs, Polish PESEL numbers, German tax
  IDs, passport and VAT numbers, and bank details, each with its check digit
  or after the word for it.

## 0.28.0

A minor, for an addition. 0.27.0 went to PyPI on 14 November 2026 from
deliverd-sdk b4ba441; this was opened as 0.27.1.

### Added

- **`deliverd.adapters.perplexity`: Perplexity's Agent API.**
  `run_with_deliverd_approvals(client, deliverd, create_kwargs=…)` creates a
  response and keeps answering it until it asks for nothing more: each
  `mcp_approval_request` from an MCP server or connector with
  `require_approval` is decided by a person and answered with an
  `mcp_approval_response` (a no carries the person's reason), and, given
  `run=`, each `function_call` runs only on a yes. Follow-ups chain with
  `previous_response_id`, or with `replay=True` resend the conversation for
  accounts under zero data retention. `approval_responses_for()` and
  `run_function_calls()` do one round, for a loop you own; `_async` variants
  take `AsyncPerplexity` and an `AsyncDeliverd`. Works with the `perplexityai`
  package or the OpenAI client pointed at `https://api.perplexity.ai/v1`.
  Requests are keyed `perplexity:<id>`.

## 0.27.0

A minor, for an addition. 0.26.0 went to PyPI on 14 November 2026 from
deliverd-sdk 5bbd276; this was opened as 0.26.1.

### Added

- **`deliverd.adapters.antigravity`: Google Antigravity agents.**
  `deliverd_hook(deliverd, approvers=…, when=…)` is an Antigravity SDK
  `PreToolCallDecideHook` for `LocalAgentConfig(hooks=[…])`: the calls `when`
  picks wait for a named person, an approved call runs unchanged, and anything
  else is stopped with the reason as the hook's message, so the agent reads the
  person's words. `approval_handler(deliverd, …)` is the same question as an
  `ask_user` handler for `policy.ask_user(tool, handler=…)` (yes or no only).
  `actions=` lets a gate decide first; each call is one request keyed
  `antigravity:<call id>`; a wait that runs out stops the call and leaves the
  request open; any error asking stops it. Nothing is imported from
  `google.antigravity` until the hook is built.

## 0.26.0

A minor, for an addition. 0.25.0 went to PyPI on 7 November 2026 from fd1c513;
this was opened as 0.25.1.

### Added

- **`deliverd.adapters.managed_agents`: Claude Managed Agents, hosted or
  self-hosted.** A toolset with `permission_policy: always_ask` (MCP toolsets
  ask by default) pauses the session on `requires_action`;
  `answer_tool_confirmations(client, session_id, deliverd)` asks a person about
  each held call and sends `user.tool_confirmation` events, with the person's
  reason as the `deny_message` on a no. `follow_session` follows one session's
  stream; `watch_sessions` polls for idle sessions, for a self-hosted server,
  which sends no webhooks. A correction is declined with the approved values,
  an undecided call is left waiting, `actions=` lets a gate decide first, and
  each call is one request keyed `managed-agents:<event id>`. Pass
  `Anthropic()`; nothing is imported from `anthropic`.

## 0.25.0

A minor, for an addition. 0.24.0 went to PyPI on 1 November 2026 from 31bd1eb;
this was opened as 0.24.1.

### Added

- **`require_decision(client.decision_tokens, request.headers, action=…, input=…)`**:
  the check a route makes before it acts, reading the token from the
  `Deliverd-Decision` header or `Authorization: Deliverd <token>`
  (`token_from_headers`). Works with FastAPI, Flask and Django headers.
- **The agent that asked, and replay protection.** Tokens now name the
  Deliverd agent that asked and carry their own id. `agent=` refuses a token
  another agent earned; `replay=MemoryReplayGuard()` (or your own
  `ReplayGuard` over Redis) refuses the same token twice, and `claim_once`
  applies a guard to a result you verified yourself. Tokens issued before
  these claims still verify; a guard refuses one with no id. New reasons:
  `wrong_agent`, `replayed`.

## 0.24.0

A minor, for an addition. 0.23.0 went to PyPI on 1 November 2026 from fff21f5;
this was opened as 0.23.1.

### Added

- **`workspace_studio` webhook endpoint format**, and `run_as` on
  `webhook_endpoints.create`: an endpoint that starts a Google Workspace
  Studio flow, fired as the flow's owner (`run_as`). The URL must be the
  trigger's own `https://workspacestudio.googleapis.com/v1/triggers/{id}:fire`
  address. The Deliverd add-on for Workspace Studio registers these itself.

## 0.23.0

A minor, for an addition. 0.22.0 went to PyPI on 1 November 2026 from 91947bc;
this was opened as 0.22.1.

### Added

- **`recommendation=` on `approvals.create()`**: what your model or decision
  engine recommends (`{"verdict": "approve" | "reject", "summary",
  "confidence", "rationale", "source"}`), shown to the approver as context.
  Where the organisation has blind review on, a high or critical risk
  request's recommendation is shown only after the approver records their own
  view. `ApprovalData.recommendation` returns it.

## 0.22.0

A minor, for an addition. 0.21.0 went to PyPI on 28 October 2026 from
d1ffe75; this was opened as 0.21.1.

### Added

- **`context.changed`** in `WEBHOOK_EVENTS`: an opt-in webhook event sent
  when a person confirms or retires knowledge, or a playbook or approved
  prompt goes into force or is retired. It carries what changed and where to
  fetch the file (`agentsMdUrl`, `exportUrl`), for a sync that keeps another
  tool in step.

## 0.21.0

A minor, for additions. 0.20.0 went to PyPI on 25 October 2026 from ae62d74;
this was opened as 0.20.1.

### Added

- **Approved prompts**: a playbook of kind `prompt` holds an organisation's
  agreed words for a piece of work, with `{input}` placeholders, an owner, a
  review date and its limitations, versioned and approved like any playbook.
  `deliverd.playbooks.use(playbook_id, inputs={...})` hands out the version
  in force, filled in, and records the use against the version
  (`UsedPrompt`). `playbooks.draft(..., prompt={"text": ...})` drafts one
  instead of `steps`, and `playbooks.list(kind="prompt")` lists them.
  `PlaybookData` gains `kind` and `prompt`.

- **Microsoft Purview in `screen()`**: `purview_check(token=…, user_id=…,
  app={"name": …, "entra_app_id": …})` asks your organisation's Purview
  (Microsoft Graph `processContent`) about a text before it goes to a model,
  and `screen(text, purview=…)` holds its answer beside Deliverd's. The text
  goes from your machine to Microsoft, never to Deliverd; Deliverd is sent only
  the outcome. A Purview `block` denies, on every plan; a `warn` puts it to a
  person; `audit` holds nothing back. `on_unavailable` (`ask` by default) says
  what happens when Purview cannot be reached. `ScreenData.purview` echoes what
  was sent.
- **`entra_app_token(tenant_id, client_id, client_secret)`**: a Graph token
  for an app acting as itself, cached until shortly before it expires, for
  `purview_check` where there is no signed-in user.

### Fixed

- **`screen()` finds more and flags less**, with the same detectors as
  Deliverd Screen: a private key is redacted whole rather than its first line;
  the user and password in a connection string are a secret rather than part
  of an email address; `.env` credentials are found quoted or not; North
  American phone numbers and IPv6 addresses are found; and versions such as
  `v1.2.3.4`, times and MAC addresses are no longer IP addresses.

## 0.20.0

A minor, for additions. 0.19.1 went to PyPI on 21 October 2026 from 9d480e9;
this was opened as 0.19.2.

### Added

- **`deliverd.knowledge`**: the organisation's knowledge, shared by every
  agent. `search()`, `get()`, `propose()` (a person confirms it; a secret is
  refused), `edit()` a proposal, `promote_finding()`, `export_markdown()` and
  `export_json()`, `import_markdown()` for a Deliverd export or an AGENTS.md,
  `agents_md()`, and `given(task_id)` for what a run was given.
- **`deliverd.playbooks`**: `list()`, `get()`, `draft()`, `draft_version()`,
  `update_draft()`, `request_approval()` and `start()`, which runs the version
  in force as an objective with a side task per step. A person, or an
  approval, puts a playbook in force; a key never does.
- **`knowledge` and `playbook` on `TaskContext`**: the confirmed knowledge for
  the task, and its playbook step with the call its rule needs.
- Both on `AsyncDeliverd` too.

### Added

- **`risk_indicator.breached`** in `WEBHOOK_EVENTS`: an AI risk indicator went
  red for a month, with its figure, limits, owner and a link to the stop
  controls. It never stops anything itself.

## 0.19.1

A patch. 0.19.0 went to PyPI on 21 October 2026 from 80475ec.

### Fixed

- **A no-break space counts as a space in `screen()`**, as it does in the
  TypeScript SDK: "born on" followed by a no-break space and a date is found
  as a date of birth, and the same for `password = "..."`.
- **Reasons read properly**: "2 IP addresses", "2 dates of birth" and
  "1 Irish PPS number", where they said "2 IP addresss", "2 date of births"
  and "1 irish pps number".

## 0.19.0

A minor, for additions. 0.18.1 went to PyPI on 15 October 2026 from 4c58d4e;
this was opened as 0.18.2, and it carries that patch's change too.

### Added

- **Names, from a model you plug in.** `deliverd.screen()` takes
  `detectors`, callables from the text to spans that run on your machine
  beside the patterns, and `spans` already found. A new kind, `person_name`,
  is counted like any other. The open-source `deliverd-screen` has adapters
  for Hugging Face pipelines and Presidio. `DetectedSpan` is exported.

- **`deliverd.governance`, the rest of Compliance Mode**, sync and async, as
  in the TypeScript SDK. `ai_systems.list`, `get`, `register`, `update` and
  `record_model_change`; `check_authority(action)`; `incidents.report`, `get`,
  `list`, `list_page` and `draft_report`; and `frameworks()`,
  `framework_mapping()`, `create_custom_framework()`, `ict_register()` and
  `summary()`, which return the API's own dicts. On tasks, `govern`,
  `update_governance_profile`, `request_control_approval`,
  `trigger_reassessment` and `evidence_pack`. New models: `AiSystem`,
  `AiSystemDetail`, `AuthorityDecision`, `AiIncident`, `AiIncidentDetail`,
  `IncidentReport`, `ReportingSchedule`, `ReportingStep`,
  `DraftedIncidentReport`, `Reassessment`, `ReassessmentResult`,
  `ModelChangeResult` and `ControlApprovalResult`.
- **`deliverd.screen(text, ai_system_id=...)`**, the pre-send check: before
  text goes to an AI model, find the email addresses, phone numbers, IBANs,
  card numbers, national identifiers, secrets, special-category data and your
  own terms in it, and ask Deliverd whether that model may receive them. The
  detectors run in the SDK, so only counts by kind are sent, never the text.
  `allow` sends it as it is; `redact` gives `screened.text` with placeholders
  such as `[EMAIL_1]`, and `screened.restore(answer)` puts the values back;
  `ask` waits for a person's approval; `deny` sends nothing. Every paid
  plan; on Free the call is refused with `feature_unavailable`. The detectors are
  held to the TypeScript SDK's by `packages/conformance/screening.json`.
- **Pydantic AI** (`deliverd.adapters.pydantic_ai`). `deliverd_approvals(deliverd, ...)`
  is a `HandleDeferredToolCalls` capability that answers the tool calls an
  agent defers for approval — `requires_approval=True`, `ApprovalRequired`,
  `ApprovalRequiredToolset` — inside the run. Each is a request keyed
  `pydantic-ai:<tool_call_id>`; a declined call goes back to the model as
  `ToolDenied` with the person's reason. A call nobody decided before `timeout`
  is left in the run's `DeferredToolRequests` output, for
  `resolve_deferred_tool_requests` (and `_sync`) to answer later.
- **CrewAI** (`deliverd.adapters.crewai`). `register_deliverd_approvals(deliverd, ...)`
  registers a before and an after tool-call hook: the before hook asks and
  waits, the after hook replaces CrewAI's "Tool execution blocked by hook" with
  why the call did not run. A call is keyed by its task and input
  (`crewai:<task id>:<digest>`), since CrewAI gives a call no id. A wait that
  runs out blocks the call, and any failure to ask blocks it too, because
  CrewAI runs the tool when a hook raises. `deliverd_tool_hooks` returns the
  pair unregistered, for one crew's `@before_tool_call` and `@after_tool_call`.

- **Amazon Bedrock Agents** (`deliverd.adapters.bedrock`).
  `invoke_with_deliverd_approvals(client, deliverd, invoke_kwargs=...)` invokes
  an agent through boto3's `bedrock-agent-runtime` client and answers each
  return of control on the same session: `CONFIRM`, or `DENY` with the person's
  reason in `responseBody`. Each call is keyed `bedrock:<invocationId>:<n>`.
  Return of control without confirmation (`RESULT`,
  `USER_CONFIRMATION_AND_RESULT`) is answered when `run_action` is given, and
  runs only approved calls. `confirmation_results_for` (and `_async`) does one
  round.
- **Strands Agents** (`deliverd.adapters.strands`), for agents on Amazon
  Bedrock AgentCore. `DeliverdApprovals(deliverd, ...)` is a hook provider whose
  before-tool-call hook asks and waits; anything but an approval sets
  `cancel_tool` to the reason. Keyed `strands:<toolUseId>`; fails closed.
- **Google ADK and Vertex AI Agent Engine** (`deliverd.adapters.adk`).
  `deliverd_before_tool_callback(deliverd, ...)` (and `_async`) is a
  `before_tool_callback` that returns `{"error": reason}` for a call that was
  not approved; `run_with_deliverd_confirmations(app, deliverd, ...)` answers
  `adk_request_confirmation` for an `AdkApp` on Agent Engine, and
  `confirmation_responses_for` (and `_async`) does one round. Both keyed
  `adk:<function call id>`.
- **Muse Spark** (`deliverd.adapters.muse_spark`), for Meta's model on the
  Meta Model API. `run_function_calls(deliverd, resp.output, run_tool, ...)`
  asks about each Responses API `function_call`, runs only the approved ones
  and returns a `function_call_output` for every call: the result, or why it
  did not run. `run_tool_calls` does the same for a Chat Completions message's
  `tool_calls`, and both have `_async` variants. Calls are keyed
  `muse-spark:<call id>`.

None of these frameworks becomes a dependency: the adapters read their objects
by shape and import nothing from them until they build an answer or register a
hook.

- **`agent` and `model` on `approve()`, `review()` and `collect()`** and their
  `create()`s, sync and async. Say which agent is asking
  (`agent={"name": ..., "provider": ..., "external_id": ...}`, each optional)
  and the model it runs on. The API stores them, puts them in the request's
  audit event and shows them on the request and its project, marked as
  declared; nothing is decided on them. `ApprovalData`, `ReviewData` and
  `CollectionData` return them as `agent` (a `DeclaredAgent`) and `model`,
  `None` when unsaid. Development mode echoes them.

### Changed

- **`WEBHOOK_FORMATS` takes `"discord"`**: an endpoint that posts each event
  to a Discord channel webhook as an embed with a link button.

### Changed

- **The source is public.** The package is published from
  [deliverd-dev/deliverd-sdk](https://github.com/deliverd-dev/deliverd-sdk),
  and the PyPI page gains Source and Changelog links to it.

## 0.18.1

A patch. 0.18.0 went to PyPI on 14 October 2026 from e914335. The API is
unchanged.

### Changed

- **The PyPI page says how to start.** The README opens with a free-account
  link and the three steps from install to a first request, and the project
  links gain "Free account". Every deliverd.dev link on the page carries
  `utm_source=pypi&utm_medium=package&utm_campaign=python-sdk`, so a sign-up
  from it is counted against this package.
- **`no_api_key` says where an account comes from.** The hint ends with the
  free sign-up link, for the person who installed the package before they had
  an account.

## 0.18.0

A minor, for an addition. 0.17.0 went to PyPI on 14 October 2026 from fdba5f5;
this was opened as 0.17.1.

### Added

- **The release a run tested** (`release=` on `tasks.submit_evidence` and
  `task.submit_evidence`, beside `results`, a `report` or a `pull`, and
  `EvidenceRun.release`, an `EvidenceRelease`): any of `provider`, `model`,
  `model_version`, `prompt_hash` and `guardrails_hash` — digests, never the
  text, as `deliverd governance release` records them. Evidence that names a
  release other than the one the AI system now runs does not count towards a
  control, so results of an old prompt cannot open the gate for a new one.
  Evidence that names none counts as before.
- **`other_release`** on a governed task's controls (how many pieces of
  evidence tested another release) and on each piece of evidence (how its
  release differs, in a sentence).

### Changed

- **`tasks.submit_evidence` and `task.submit_evidence` say that `pull` reads
  LangSmith, Braintrust and Weave too** (`{"source": "langsmith", "experiment":
  "credit-memo-v12"}`, or `"source": "braintrust"` or `"weave"`, whose
  `experiment` is the evaluation's name).
  `pull` is passed as given, so this works with any version that has it; the
  server reads it once LangSmith is connected in Admin → Integrations.

## 0.17.0

A minor, for an addition. 0.16.0 went to PyPI on 14 October 2026 from 0ff304d;
this was opened as 0.16.1.

### Added

- **An organisation's default thresholds on each governance control**
  (`GovernanceControl.thresholds_source`, `GovernanceControl.default_thresholds`).
  An owner or an administrator sets a default bar for an evidence control in
  Admin → Agent governance → Frameworks, and every governed task whose control
  has no thresholds of its own is judged against it. `thresholds` is now the
  bar that applies, `thresholds_source` says whose it is (`task` or
  `organisation`), and `default_thresholds` is the organisation's default
  whether or not the task has its own. A person sets both; no key does.

## 0.16.0

A minor, for an addition. 0.15.0 went to PyPI on 13 October 2026 from 3e504e2;
this was opened as 0.15.1.

### Added

- **`pull` on `tasks.submit_evidence` and `task.submit_evidence`**, sync and
  async: name an experiment in the organisation's connected Langfuse —
  `{"source": "langfuse", "experiment": "credit-memo-v12"}`, with
  `experiment_id` or `since` if needed — instead of sending `results` or a
  `report`. The server reads it with the organisation's keys, which the caller
  never holds; an owner or an administrator connects Langfuse in Admin →
  Integrations.

## 0.15.0

A minor, for a removal, and the PyPI page. 0.14.0 went to PyPI on 13 October
2026 from 29fa0bb; this was opened as 0.14.1.

### Removed

- **`tasks.set_thresholds` and `task.set_thresholds`**, sync and async.
  Thresholds are set by a person, on the task's page in the app, and no key
  sets them — an agent's, or a person's own, which an agent may be holding —
  because whatever submits the results must not also decide what passes. The
  server refused the call to every key, so it never worked; the route behind
  it is gone too. Reading a control's `thresholds` and `scores` is unchanged.

### Changed

- **The README**, which is the PyPI page, now shows sharing with
  `capability="comment"` (0.13.0), Compliance Mode evidence and the governance
  gate (0.14.0), and `confirm()`, none of which it mentioned. The development
  mode example imports `DevelopmentOptions`, which it used without importing.
  In-page links, which PyPI renders without anchors, and the maintainers'
  release steps (now `RELEASING.md`) are gone; the closing links go to public
  pages rather than to paths in this repository.
- **The project links** go to deliverd.dev — the docs, the quickstart, the API
  reference and support — rather than to `/developers`, which only redirects,
  and to Source and Issues links that are 404 for anyone outside this private
  repository.
- **The licence** is the PEP 639 expression `MIT`, so the sidebar says "MIT"
  rather than the whole licence text; the licence classifier it replaces is
  deprecated alongside it.
- **Python 3.14** is listed, and CI now runs the suite on it as well as on 3.9.

## 0.14.0

A minor: Compliance Mode on tasks, with scored evidence. 0.13.0 went to PyPI
on 12 October 2026 from 8d8877b; this was opened as 0.13.1 and renamed when the
surface grew.

### Added

- **`tasks.governance(task_id)`** — a governed task's controls (with their
  `thresholds` and `scores`), evidence, readiness and gate.
- **`tasks.submit_evidence(task_id, type, title, ...)`** — evidence for the
  controls it speaks to: a link, what a run measured as `results`, or a tool's
  own `report` (`promptfoo`, `inspect`, `garak`, `weave`, `braintrust`, `junit`
  or `deliverd`), read by the server. A control with thresholds is met only
  when its newest scored evidence meets them.
- **`tasks.check_governance_gate(task_id, action=None)`** — `allowed`, what is
  missing, what blocks it, and the `scores` of each control with thresholds.
- **`tasks.set_thresholds(task_id, control, thresholds)`** — what a control's
  scored evidence must meet, or `None` to clear. A person's key only; an
  agent's is refused with `not_permitted`.
- The same four on a `Task` and awaited on `AsyncDeliverd`, and the types:
  `Governance`, `GovernanceControl`, `GovernanceGateCheck`, `EvidenceResult`,
  `EvidenceRun`, `ControlThresholds` and the rest.

## 0.13.0

A minor: a share can let its audience comment. 0.12.0 went to PyPI on 9
October 2026 from 6d6ba5e; this was opened as 0.12.1 and renamed because it
adds to the API.

### Added

- **`reports.share(report_id, audience, capability=None)`**, and the same on
  `AsyncDeliverd` — `"view"` (the default) or `"comment"`, sent as
  `capability` on `POST /reports/{idOrSlug}/share`. Leave it out and the
  request is the same as before.

### Worth knowing

- "Can manage", which lets someone share a report on, is not offered: it is a
  person's decision, made in the app, and the API refuses it from a key.

## 0.12.0

A minor: an approver decides inside your product, and an organisation's
webhook endpoints are managed from code. 0.11.0 went to PyPI on 9 October
2026 from f49dba0; this was opened as 0.11.1 and renamed because it adds to
the API.

### Added

- **`approvals.create_session(approval_id, approver, mode="hosted", origin=None, return_url=None, expires_in=None)`**
  — a decision session: a page on which one approver decides one request.
  `mode="hosted"` returns a `url` to send them to; `mode="embedded"` returns a
  `client_secret` to mount with `https://deliverd.dev/elements/v1.js`, framed
  only by `origin`. Both come back once. Neither decides anything: the
  approver signs in, or confirms a code sent to their own address, first.
- **`decision_sessions.get(session_id)` and `decision_sessions.expire(session_id)`**,
  and the `DecisionSession` model.
- **`approvals.list(approver=...)`** — one person's inbox: a member's id or
  email, or an admitted guest's email. On `list_page` too, and on the async client.
- **`deliverd.webhook_endpoints`**, over `/api/v1/webhook-endpoints`:
  `list()` / `list_page()`, `create()`, `get()`, `update()`, `delete()` and
  `test()`, with the same names awaited on `AsyncDeliverd`. `create()` returns
  the endpoint with its signing `secret` — the only call that ever does.
  `test()` sends one event now and returns what the endpoint answered.
- `WebhookEndpoint`, `CreatedWebhookEndpoint` (with `secret`),
  `WebhookTestResult` and `WEBHOOK_FORMATS`.

### Worth knowing

- Every webhook endpoint call needs the `webhooks:manage` scope **and** a key
  held by an owner or an administrator, checked on every call
  (`not_permitted` otherwise). An agent key is refused, reads included
  (`agent_not_permitted`). A key issued before the scope existed does not
  have it: reissue it.
- Development mode simulates neither decision sessions nor webhook endpoints:
  they raise `development_only`.
- `update()` leaves out any argument you do not pass, so `description=None`
  does not clear a description; pass `description=""` for that.

## 0.11.0

A minor: a person approves the tool calls of an agent built on Microsoft's
stack. 0.10.0 went to PyPI on 8 October 2026 from 87414b1.

### Added

- **`deliverd.adapters.agent_framework`**, for Microsoft Agent Framework
  (`agent-framework` 1.x). `run_with_deliverd_approvals(agent, messages,
  session, deliverd, ...)` runs the agent and answers every
  `function_approval_request` with a person's decision, on the same session,
  until nothing is waiting. `resolve_approval_requests()` (awaited) and
  `resolve_approval_requests_sync()` do one round for a loop you own.
  `deliverd_approval_rule()` is an `auto_approval_rules` entry for
  `ToolApprovalMiddleware` and `create_harness_agent` that lets a call through
  without a prompt when it needs no person.
- **`deliverd.adapters.foundry`**, for Microsoft Foundry Agent Service's MCP
  approvals (`azure-ai-projects` 2.x). `run_with_deliverd_approvals(client,
  deliverd, create_kwargs=...)` answers every `mcp_approval_request` with
  `mcp_approval_response` items chained by `previous_response_id`, and
  `approval_responses_for()` does one round. Both have `_async` twins.
- `deliverd.adapters.Resolution`, what a round came to: `responses` to send,
  `pending` call ids, and the `reasons` each declined call was declined for.
  `CallDescription`, `default_description()` and `DEFAULT_TOOL_EXPIRY` (an
  hour) beside it.

Every adapter takes `approvers`, `when(tool, input)`, `describe`, `actions`
(a tool put to a Deliverd action's gate instead of an approval), `expires_in`,
`timeout`, `flow_id` and `metadata`. Each call is one request keyed by its
call id — `agent-framework:<call_id>`, `foundry:<id>` — so a retried round
does not ask twice.

### Worth knowing

- Neither framework is a dependency, and importing an adapter imports neither.
  Agent Framework's `Message` is imported when the loop sends one.
- A wait that runs out leaves the call **pending**, not refused: both
  frameworks keep the request answerable, and the Deliverd request is found
  again by its id.
- A call approved only with changes is **declined**, with the approved values
  in its reason. Neither framework can run a corrected call.
- Agent Framework tells the model that a declined call was rejected and not
  why: its approval response has no field for a reason. Foundry's answer
  carries the reason in `reason`; `send_reason=False` leaves it off.

## 0.10.0

A minor: a task keeps its reports.

### Added

- `task_id=` on `reports.publish()` and `reports.update()`: the task (an
  objective or a side task) a report is written for. It is then listed on the
  task and returned in its context. A later publish naming another task moves
  it there; leaving `task_id` out keeps it where it is. Naming a task needs
  `tasks:read` on the key, and the Tasks feature on the plan
  (`feature_unavailable` otherwise).
- `flow_id=` on `reports.publish()`, which the API has accepted since flows
  shipped and this package could not send.
- `reports` on `TaskContext`, a list of `TaskContextReport` (`id`, `title`,
  `url`, `version`, `published_at`): up to ten live reports published for the
  task, newest first. Empty in development mode, which publishes nothing.
- `task_id` on `ReportData`.

New keyword arguments go after `idempotency_key`, so a call that passes the
existing ones by position still means what it did.

## 0.9.0

A minor: Compliance Mode.

### Added

- `governance=` on `tasks.create()`, a dict with the API's field names, to
  govern an objective from the start: the AI system, purpose, owners, risk,
  data classification and oversight. Business and Enterprise only; other
  plans are refused with `feature_unavailable`.

## 0.8.0

A minor: Task Graph. What the work is for, kept apart from the conversation
doing it.

### Added

- **`deliverd.tasks`**: `create()` (an objective; with `external_id`, an open
  one you already started comes back instead, `task.resumed`), `get()`,
  `list()` / `list_page()`, `context()`, `graph()`, `update()`,
  `create_side_task()`, `add_finding()`, `request_decision_approval()`,
  `complete()`, `apply()`, `reopen()`, `cancel()` and `link()`, awaited in
  `deliverd.aio` as well.
- **`Task`**, the handle those return: the same calls without the id, plus
  `refresh()`, and `active`, `completed`, `cancelled`, `is_side_task` and
  `resumed`.
- `TaskData`, `TaskState`, `TaskSnapshot`, `TaskResult`, `TaskNode`,
  `TaskFinding`, `TaskContext`, `TaskGraph`, `AppliedSideTask`,
  `DecisionApproval`, `TaskLinkResult` and their parts; `TASK_KINDS`,
  `TASK_STATUSES`, `SETTABLE_TASK_STATUSES`, `TASK_OUTCOMES`,
  `FINDING_KINDS`, `DECISION_STATUSES` and `TASK_LINK_KINDS`.
- Development mode serves the Task Graph offline, except
  `request_decision_approval()`, which needs the real API.
- Errors for the Task Graph's refusals (`version_conflict`, `not_completed`,
  `already_applied`) carry a `hint` naming the call that comes next.
- Webhook event names `task.completed`, `task.blocked` and
  `side_task.completed`. The last two reach only an endpoint that names them.

### Fixed

- `deliverd.aio` annotated two return types with class names that do not
  exist (`AsyncGateDecision`, `AsyncReviewOutcome`). They are the plain
  `GateDecision` and `ReviewOutcome` they always returned.

### Worth knowing

- A decision recorded as a finding is a suggestion until a person confirms
  it. Putting one to an approval needs `approvals:write` as well as
  `tasks:write`.
- Only a person changes what a task is for: `update(objective=...)` from an
  agent is refused. Record the change you propose as a finding.

## 0.7.1

No change to the API: the same surface as 0.7.0, republished from 82161f5.

## 0.7.0

A minor: agent governance. Gates say whether you may act *now*, what the
permission covers, and take a report of what you did with it.

### Added

- **`Gate.can_execute`**: authorised, inside its window, with a use left, not
  revoked. Branch on this rather than `allowed`. It is the organisation's
  authorisation only — the platform your agent runs on may still ask its user
  to confirm, or refuse.
- **`Gate.decision`**, **`blocked_because`**, **`scope`**, **`changes_requested`**;
  `GateData` gains `decision`, `can_execute`, `blocked_because`, `scope`,
  `authorisation`, `action_id`, `agent_id`, `flow_id`, `supersedes_gate_id`,
  `description`, `requested_by`, `created_at`, `callback_secret` and
  `executions`.
- **`gates.create()`** takes `description`, `destination`, `classification`,
  `risk`, `artifact`, `agent`, `execution`, `supersedes_gate_id`,
  `callback_url` and `metadata`. **`gates.check()`** is the same call, named
  for what it does.
- **`Gate.record_execution()`** / **`gates.record_execution()`**: report what
  was done. A different artifact hash is refused as `approval_invalidated`, a
  different destination as `destination_mismatch`, a second use as `gate_used`.
- **`Gate.cancel()`** / **`gates.cancel()`**, **`gates.release()`** (Deliverd
  makes a staged report version live, and the receipt is `verified`) and
  **`gates.evidence()`**.
- `ExecutionReceipt`, `GATE_DECISIONS`; `changes_requested`, `revoked` and
  `used` statuses; `approval.changes_requested` and the opt-in `gate.*`
  webhook events.
- The development transport simulates execution and cancellation.

### Fixed

- A gate's `input` is sent with its keys exactly as written. They were
  converted to camelCase, so a policy matching on `amount_gbp` never saw it.
- A development gate's `settledAt` is a timestamp, not a clock reading.

## 0.6.0

A minor: `ApprovalData` and `GateData` gain `concerns`.

### Added

- **`concerns`**: what the organisation's ethics rules asked whoever decides to
  weigh, as `{"principle", "rule", "concern"}` dicts, as the rules read when the
  request was made. Empty when nothing matched. `None` from a server that
  predates it.

### Worth knowing

- A request with concerns is approved with a written reason, and never from
  the sign-in-free link in an approval email.
- At the gate, a concern turns a policy's `allow` into a person.

## 0.5.0

A minor: callbacks and approve-with-changes add to the public surface.

### Added

- **Approve with changes.** `approve()` and `approvals.create()` take `input`
  (the arguments you will run with) and `editable_fields` (the ones a person
  may correct). The `Decision` carries `input`, what to run with, and
  `changes`, what they changed, as `{"field", "from", "to"}` dicts. `input` is
  `None` for anything but an approval, so run with `decision.input`. Gates
  return the corrected input with `changes` too. Development mode applies
  `DevelopmentOptions(edits=...)`, so the path runs offline.
- **Be called back instead of polling.** `approve()`, `review()`, `collect()`
  and their `create()` methods take `callback_url`. When a person answers,
  Deliverd POSTs the outcome there, signed, and retries if your endpoint is
  down. The handle `create()` returns carries `callback_secret`, which is
  handed over once; keep it with whatever receives the callback.
- **`deliverd.webhooks.construct_callback(callback_secret, body, header)`**
  verifies and parses one, returning a `CallbackEnvelope` (`event`,
  `sent_at`, `request_type`, `request_id`, `data`). `approval.question` means
  the approver asked something and is waiting on your answer; every other
  event is the request settling.

### Not changed

`wait()` still polls. A callback is for code that should not hold a process
open while a person decides: a serverless function, a durable workflow.

## 0.4.1

A patch, and it has to be one: nothing was added to the public surface. No new
export, no new method, no change to `DeliverdError` or to the four properties
you branch on — `is_auth`, `is_rate_limit`, `is_not_found`, `is_conflict`.
What changed is what the errors *say*: ten codes that used to arrive as the
server's sentence and no next step now carry one.

### Changed

- **The gate and its policy explain themselves.** `unknown_action`,
  `invalid_input`, `invalid_rules`, `duplicate` and `superseded` had no entry
  at all: the newest surface in the API and the one a reader is least likely
  to recognise. The first two are met through `deliverd.gate()`; the last
  three come from authoring policy, which no namespace covers, so you reach
  them through `deliverd.http`.

- **Five 404s say which kind of "not there" they mean.** `not_found`,
  `agent_not_found`, `upload_not_found`, `question_not_found` and
  `quote_not_found`. Two carry a fact the server's message cannot:

  - **A 404 is also what this API says when the thing exists and is not
    yours.** It does not say which, deliberately — saying would tell you
    whether the id exists for somebody else. So "it was deleted" is a guess,
    and a retry cannot turn it into anything else.

  - **A publish consumes the bundle it reads.** `upload_not_found` is what a
    *second* publish with the same `upload_id` gets, which usually means the
    first one worked. Look at the report before uploading again, or you will
    publish it twice.

- **`insufficient_scope` says the part that stops a wasted retry:** nothing is
  wrong with the credential, so replacing it with another carrying the same
  scopes fails identically. The key has to be reissued with the scope named.

### Not changed

`auth_error`'s hint is back to what it was in 0.4.0 after briefly carrying
scope advice in development. A missing scope is `insufficient_scope`, which
the API has answered separately since 21 September 2026; before that the two
shared a code, so an older server answers `auth_error` for both.

`aio.py` is generated from the synchronous client and needed no regeneration:
the explanations are data, not methods, and `AsyncDeliverd` reads the same
table.

## 0.4.0

### Added

- **`gate()`** — ask whether to act, before acting. The other primitives ask a
  named person something; this one asks your **organisation's policy** whether
  the action may happen at all, and the answer comes from rules an
  administrator wrote and your code does not see.

  ```python
  decision = deliverd.gate(
      action="finance.refund",
      external_id=f"refund:{order.id}",
      input={"customer_id": order.customer_id, "amount": 1240, "currency": "GBP"},
  )
  if not decision.allowed:
      return
  stripe.Refund.create(**decision.input)
  ```

  Three answers, one field to branch on: a rule permitted it, a rule refused it
  (`reason` and `rule` say which — do not retry it under another name), or no
  rule settled it and a person was asked, in which case `gate()` waited for
  them. `wait=False` returns as soon as the decision is raised.

  **Execute with `decision.input`, not the dict you passed.** It is what the
  action's schema validated and what an approver actually saw.

  **`external_id` is required**, which no other call here is. A random
  per-attempt key guards a retried *request*; this guards a retried *decision*.
  A crashed agent re-running its refund step must re-read the answer it already
  got rather than ask a second person about the same money — and no id this
  library could invent would know which two calls are the same attempt.

- **`deliverd.gates`** — `create()` and `get()`, for work that resumes on a
  webhook rather than inside the call. `AsyncDeliverd.gates` mirrors it, and a
  handle that comes back is an async handle.

- **`GateData`, `GateDecision`, `GATE_STATUSES`, `GATE_OUTCOMES`** and the
  `gate.denied` webhook event.

- **`denied` as a development outcome.** `DELIVERD_DEV_OUTCOME=denied`
  rehearses a *policy* refusal — the one ending nothing else here can have, and
  the branch agents most often forget to write. The other four mean what they
  always did.

## 0.3.0

### Added

- **`AsyncDeliverd`** — the same client, awaited. Same names, same arguments,
  same return types, and a handle that comes back is an async handle, so
  `await (await deliverd.approvals.create(...)).wait()` cannot quietly block
  your event loop.

  ```python
  from deliverd.aio import AsyncDeliverd
  deliverd = AsyncDeliverd()
  outcomes = await asyncio.gather(*[deliverd.approve(title=t) for t in titles])
  ```

  **Every call runs the synchronous one on a worker thread**, and that is a
  decision rather than a shortcut. This package has no dependencies — checked,
  and most of why anyone trusts it — and the standard library has no async HTTP
  client, so a native transport would mean hand-written HTTP/1.1 and TLS over
  `asyncio` streams: several hundred lines of protocol in a package whose pitch
  is that there is nothing to audit.

  You get ergonomics and real concurrency; you pay one thread per call in
  flight. Right for the tens of concurrent asks an agent makes, wrong for
  thousands.

  `webhooks`, and the `to_decision()` / `to_outcome()` / `to_collected()`
  conversions, are not awaited: no request, so no `await`.

  The module is generated from the synchronous classes by
  `scripts/gen_async.py`, and the committed file is held to that script's
  output, so a method cannot exist on one client and not the other.

That closes the last named difference between this package and
`@deliverd/sdk`.

## 0.2.1

### Fixed

- **Development mode no longer pretends to publish.** `publish()` with
  `mode="development"` returned `status: "published"` and a `deliverd.dev`
  URL that resolves to nothing — the one shape in the offline transport that
  could be mistaken for the real thing and pasted to somebody. It raises now,
  naming the call and the remedy, which is what every other unsupported call
  there already did.

  Asking a person can be simulated because there is an imaginary approver and
  the answer is a value. Publishing puts bytes somewhere, and there is nowhere
  local to put them.

- **Flows work offline.** `flows.resume()`, `flow.approve()`, `evidence()`,
  `close()` and `cancel()` all ran against the live API and raised
  `development_only` offline, so the example in this README's own Flows
  section failed on its first line without a key. The same routes the
  TypeScript SDK has served for a while.

Both were found by a new check that reads the two SDKs' development
transports and refuses a route one serves and the other does not — the two
had drifted in opposite directions, each in silence.

## 0.2.0

Everything the TypeScript SDK offers, except one thing that is named below.

### Added

- **`deliverd.flows`** — the thread that ties one job's asks together.
  `flows.resume(title=…, external_id=…)` is the flow for a reference, started
  if it does not exist, so a restarted agent extends the job rather than
  beginning a second one. The handle is the point: `flow.approve(…)` is the
  ordinary call with the flow already named, because a `flow_id` passed by hand
  at four call sites is one that gets left off the fifth.
  `flow.evidence()` returns the whole record — every step, who was asked, what
  they said — for when somebody asks you to show your working.
- **`deliverd.comments`** — `list()` for one report's threads, `open()` for
  every open thread in the organisation without naming a report first,
  `create()`, `resolve()` and `retract()`.
- **`deliverd.schedules`** — `list()`, `create()`, `update()` and `delete()`
  for a recurring publish. Nothing here publishes: the sweep marks a schedule
  due and your agent does the work.

That closes the gap 0.1.0 named. Twelve new response types, each held to its
TypeScript counterpart field for field by a guard in the Deliverd repository.

### Still different from the TypeScript SDK

- **No async client.** Everything blocks. Inside `asyncio`, use
  `await asyncio.to_thread(deliverd.approve, title=…)`.

That is now the only difference, and it is checked, so it cannot quietly
become two.

### Unchanged and worth repeating

A bare duration is **seconds** here and milliseconds in TypeScript, because
that is what each language's own timers take. `"30m"`, `"4h"` and `"2d"` mean
the same in both.

---

## 0.1.0

First release. `approve()`, `confirm()`, `review()`, `collect()`, publishing,
webhook verification, and a development mode that runs the whole loop offline
with no key and no network. No dependencies; Python 3.9 and up.

# Deliverd plugin for Paperclip

[Paperclip](https://github.com/paperclipai/paperclip) runs a company of AI
agents: an org chart, a task board, heartbeats and budgets. Its approvals go to
one human "board". This plugin sends them to Deliverd instead, where the
person who answers for the work decides them (in the Deliverd console, Teams,
Slack or email), with reporting lines, escalation and an audit trail. The
decision is written back to Paperclip.

What it does:

- **Approvals.** Every Paperclip approval (a hire, the CEO's strategy, a budget
  override, a board request) becomes one Deliverd request. When a person
  decides in Deliverd, the plugin decides the Paperclip approval as the board
  member you paired with them, with a note naming who decided and a link. A
  request settled in Paperclip first is withdrawn in Deliverd.
- **Tools for agents.** `check_gate`, `request_approval`, `get_approval` and
  `search_knowledge`, so a Paperclip agent can ask Deliverd's policy or a person
  before a consequential action.
- **Budget.** With a Deliverd budget set, each Paperclip cost is reported
  against it. When Deliverd refuses (the limit or its hard stop is reached),
  the agent is paused in Paperclip. Resuming it stays a person's step.
- **Finished runs.** With an action id set, each finished run is recorded in
  Deliverd, which shows the runs no gate covered.

The plugin asks Deliverd every minute; Deliverd never needs to reach your
Paperclip server, so it works behind a firewall. Nothing is decided in
Paperclip unless a person decided it in Deliverd.

## Set up

1. **In Deliverd**, under Agents, make an agent for Paperclip and give it a
   key with `approvals:write`, `approvals:read`, `gates:write` and
   `tasks:read`. To route its requests to one person, give it a reporting
   line under Agents → Platform overview → Agent teams. Otherwise name the
   approvers in the plugin's settings.
2. **In Paperclip**, add the key as a company secret.
3. Install the plugin on your Paperclip host:

   ```bash
   paperclipai plugin install @deliverd/paperclip-plugin
   ```

4. In the plugin's settings:
   - **Deliverd address**: `https://deliverd.dev`, or your own deployment.
   - **Deliverd agent key**: the secret from step 2.
   - **Deliverd deciders to Paperclip board members**: each person who
     decides in Deliverd (email or member id) and the Paperclip user id their
     decisions are recorded as. Each must be an active human member of the
     company; Paperclip checks this on every decision.
   - **Board member for anyone not listed**: the Paperclip user id used when
     the decider is not in the list. The note still names who decided.
   - Optional: a **Deliverd budget** id and an **action** for finished runs.
5. Run `paperclipai plugin list`: `deliverd.approvals` shows as ready.

## Try it

1. In Paperclip, have the CEO agent propose a hire. An approval appears.
2. Within a minute it shows in Deliverd's Approvals with the risk set to high.
3. Approve it in Deliverd. Within a minute the Paperclip approval shows
   approved, by the paired board member, with the note "Approved in Deliverd
   by …".
4. Reject one, or ask for changes: Paperclip records a rejection with the
   reason.
5. Decide one in Paperclip first: the Deliverd request is withdrawn.

## Privacy

The plugin sends Deliverd the approval's type, title, description and the
Paperclip ids, and nothing else from Paperclip. Paperclip collects telemetry
of its own unless you turn it off: set `PAPERCLIP_TELEMETRY_DISABLED=1` on the
host (see Paperclip's documentation).

## Tests

```bash
npm install
npm test
```

The tests run the plugin in Paperclip's own test harness against a fake
Deliverd.

## Licence

MIT. Paperclip is MIT-licensed by its authors; this plugin is not made or
endorsed by them.

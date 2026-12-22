"""Microsoft's Agent Governance Toolkit, with Deliverd as the person behind
``require_approval``.

The toolkit (``agentmesh``) decides in process, against the organisation's own
policies, and hands ``require_approval`` to an approval handler: a callback,
the console or a webhook. :class:`DeliverdApproval` is that handler, and it
reaches a person — on the approval page, the email link, Slack or Teams —
with the toolkit's rule, policy, action digest and versions on the request::

    from agentmesh.governance import PolicyEngine
    from deliverd import Deliverd
    from deliverd.adapters.agent_governance import DeliverdApproval, send_toolkit_audit

    deliverd = Deliverd()
    engine = PolicyEngine(approval_handler=DeliverdApproval(
        deliverd,
        approver_map={"finance-leads": "finance"},
    ))
    ...
    send_toolkit_audit(deliverd, audit_log.export())

It works both ways the toolkit asks:

* ``request_approval(request)``, the toolkit's ``ApprovalHandler``: the thin
  request with the action, rule, policy, agent and context.
* ``request_decision(request)``, the toolkit's ``ApprovalTransport`` (its
  action-bound approval protocol, ADR-0030): the full request with
  ``approval_request_id``, ``action_digest``, ``policy_version``, the
  approval chain and ``expires_at``. Filed under ``agt:<approval_request_id>``,
  so a retry or a restarted process finds the request it already made.

Both return the toolkit's own ``ApprovalDecision``. A wait that runs out is
"not approved", with a reason that says the request is still open in
Deliverd: the toolkit fails closed on a timeout, and the person can still
decide; the next ask for the same action finds that decision.

Mapped to a registered Deliverd action with ``actions``, an operation goes to
that action's gate instead, and the gate's decision token is verified against
the exact input before the toolkit is told yes.

Shapes follow ``agentmesh/governance/approval.py``,
``approval_bridge.py`` and ``approval_protocol/models.py`` (toolkit 5.0).
Nothing from the toolkit is imported unless it is installed, and then only
``ApprovalDecision``, when a decision is built.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Mapping, Optional, Sequence, Union

from ..duration import Duration
from ..errors import DeliverdTimeoutError
from ._shared import refusal_reason, structured_input

__all__ = [
    "DeliverdApproval",
    "TOOLKIT_SOURCE",
    "send_toolkit_audit",
    "toolkit_action_digest",
]

TOOLKIT_SOURCE = "agent-governance-toolkit"


@dataclass
class _FallbackDecision:
    """The toolkit's ``ApprovalDecision``, for when the toolkit is not installed (tests, a service in front of it)."""

    approved: bool
    approver: str = ""
    reason: str = ""
    decided_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))


def _decision(approved: bool, approver: str = "", reason: str = "") -> Any:
    try:
        from agentmesh.governance.approval import ApprovalDecision  # type: ignore
    except Exception:  # pragma: no cover - depends on what is installed
        ApprovalDecision = _FallbackDecision  # type: ignore
    return ApprovalDecision(approved=approved, approver=approver, reason=reason)


def _sorted_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)


def toolkit_action_digest(agent_id: str, action: str, context: Any) -> str:
    """SHA-256 of the agent, action and context: what the person approves, and the key a retry finds it by."""
    return hashlib.sha256(
        _sorted_json({"agent": agent_id, "action": action, "input": context}).encode("utf-8")
    ).hexdigest()


def _iso(value: Any) -> Optional[str]:
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def _str(value: Any) -> Optional[str]:
    if value is None:
        return None
    value = getattr(value, "value", value)  # enums
    return str(value) or None


class DeliverdApproval:
    """The toolkit's approval handler and transport, answered by a person through Deliverd."""

    def __init__(
        self,
        deliverd: Any,
        *,
        approver_map: Optional[Mapping[str, str]] = None,
        approvers: Optional[Sequence[str]] = None,
        actions: Optional[Mapping[str, str]] = None,
        timeout: Optional[Duration] = "15m",
        expires_in: Optional[Duration] = "1h",
        flow_id: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        risk: str = "high",
    ) -> None:
        #: The client: ``Deliverd()``.
        self.deliverd = deliverd
        #: Toolkit approver names to Deliverd people, teams or groups. Names not in the map pass as they are.
        self.approver_map = dict(approver_map or {})
        #: Who decides when the rule names nobody. The organisation's admins when omitted.
        self.approvers = list(approvers) if approvers else None
        #: Toolkit operations to registered Deliverd actions: ``{"payments.transfer": "finance.transfer"}``.
        self.actions = dict(actions or {})
        self.timeout = timeout
        self.expires_in = expires_in
        self.flow_id = flow_id
        self.metadata = dict(metadata or {})
        self.risk = risk

    # ── The toolkit's ApprovalHandler ────────────────────────────────────
    def request_approval(self, request: Any) -> Any:
        """The legacy handler: the action, rule, policy, agent and context."""
        action = _str(getattr(request, "action", None)) or "an action"
        agent_id = _str(getattr(request, "agent_id", None)) or ""
        context = getattr(request, "context", None) or {}
        digest = toolkit_action_digest(agent_id, action, context)
        binding = {
            "approvalRequestId": None,
            "policyDecisionId": None,
            "actionDigest": digest,
            "agentId": agent_id or None,
            "operation": action,
            "rule": _str(getattr(request, "rule_name", None)),
            "policy": _str(getattr(request, "policy_name", None)),
            "policyVersion": None,
            "chainId": None,
            "chainVersion": None,
            "expiresAt": None,
        }
        return self._ask(
            operation=action,
            external_id="agt:" + digest,
            binding=binding,
            input=context if isinstance(context, dict) else {"context": context},
            named=list(getattr(request, "approvers", None) or []),
            expires_at=None,
        )

    # ── The toolkit's ApprovalTransport (ADR-0030) ────────────────────────
    def request_decision(self, request: Any) -> Any:
        """The protocol transport: the full, action-bound request."""
        request_id = _str(getattr(request, "approval_request_id", None))
        operation = _str(getattr(request, "operation", None)) or "an action"
        expires_at = _iso(getattr(request, "expires_at", None))
        binding = {
            "approvalRequestId": request_id,
            "policyDecisionId": _str(getattr(request, "policy_decision_id", None)),
            "actionDigest": _str(getattr(request, "action_digest", None)),
            "agentId": _str(getattr(request, "agent_id", None)),
            "operation": operation,
            "rule": None,
            "policy": None,
            "policyVersion": _str(getattr(request, "policy_version", None)),
            "chainId": _str(getattr(request, "approval_chain_id", None)),
            "chainVersion": _str(getattr(request, "approval_chain_version", None)),
            "expiresAt": expires_at,
        }
        presented: Dict[str, Any] = {}
        canonical = getattr(request, "presented_canonical", None)
        if callable(canonical):
            try:
                presented = {k: _str(v) if not isinstance(v, (dict, list, int, float, bool)) else v for k, v in canonical().items()}
            except Exception:
                presented = {}
        if not presented:
            presented = {k: v for k, v in binding.items() if v is not None}
        for extra in ("subject_id", "target_resource"):
            v = _str(getattr(request, extra, None))
            if v:
                presented.setdefault(extra, v)
        external = "agt:" + (request_id or toolkit_action_digest(binding["agentId"] or "", operation, presented))
        return self._ask(
            operation=operation,
            external_id=external,
            binding=binding,
            input=presented,
            named=[],
            expires_at=expires_at,
        )

    # ── Shared ───────────────────────────────────────────────────────────
    def _ask(
        self,
        *,
        operation: str,
        external_id: str,
        binding: Dict[str, Any],
        input: Dict[str, Any],
        named: List[str],
        expires_at: Optional[str],
    ) -> Any:
        not_run = (
            "Nobody decided whether to run {} in time, so it was not run. The request is "
            "still open in Deliverd; asking again for the same action finds it.".format(operation)
        )
        gate_action = self.actions.get(operation)
        if gate_action:
            return self._gate(operation, gate_action, external_id, input, not_run)

        rule = binding.get("rule")
        policy = binding.get("policy")
        lines = []
        if rule or policy:
            lines.append(
                "{}{} asks for a person.".format(
                    "Rule {}".format(rule) if rule else "A rule",
                    " in {}".format(policy) if policy else "",
                )
            )
        else:
            lines.append("The organisation's toolkit policy asks for a person.")
        if binding.get("actionDigest"):
            lines.append("Action digest: {}".format(binding["actionDigest"]))
        if binding.get("policyVersion"):
            lines.append("Policy version: {}".format(binding["policyVersion"]))
        structured = structured_input(input)
        if not structured and input:
            lines.append("With this input:\n\n" + json.dumps(input, indent=2, default=str)[:3000])
        approvers = [self.approver_map.get(a, a) for a in named] if named else self.approvers
        kwargs: Dict[str, Any] = dict(
            title="Allow the agent to {}".format(operation),
            description="\n\n".join(lines),
            risk=self.risk,
            approvers=approvers,
            external_id=external_id,
            flow_id=self.flow_id,
            metadata={**self.metadata, "source": TOOLKIT_SOURCE, "toolkit": binding},
            timeout=self.timeout,
        )
        if structured:
            kwargs["input"] = structured
        if expires_at:
            kwargs["expires_at"] = expires_at
        else:
            kwargs["expires_in"] = self.expires_in
        try:
            answer = self.deliverd.approve(**kwargs)
        except DeliverdTimeoutError:
            return _decision(False, "", not_run)
        if answer.approved:
            # The toolkit runs what it asked about; a correction cannot reach it.
            if getattr(answer, "changes", None):
                return _decision(
                    False,
                    answer.decided_by or "",
                    "A person approved {} only with changes, so it was not run as proposed.".format(operation),
                )
            return _decision(True, answer.decided_by or "", answer.note or "")
        return _decision(
            False,
            answer.decided_by or "",
            refusal_reason(operation, answer.status, answer.note, answer.decided_by),
        )

    def _gate(self, operation: str, action: str, external_id: str, input: Dict[str, Any], not_run: str) -> Any:
        try:
            answer = self.deliverd.gate(
                action=action, input=dict(input), external_id=external_id, flow_id=self.flow_id, timeout=self.timeout
            )
        except DeliverdTimeoutError:
            return _decision(False, "", not_run)
        if getattr(answer, "status", None) == "pending":
            return _decision(False, "", not_run)
        if not answer.allowed:
            why = " {}".format(answer.reason) if getattr(answer, "reason", None) else ""
            return _decision(False, "", "Deliverd did not allow {}.{}".format(operation, why))
        if getattr(answer, "changes", None):
            return _decision(False, "", "Deliverd allowed {} only with changes, so it was not run as proposed.".format(operation))
        checked = self.deliverd.decision_tokens.verify(getattr(answer, "decision_token", None), action=action, input=dict(input))
        if not checked.ok:
            return _decision(
                False, "", "The decision for {} could not be verified ({}), so it was not run.".format(operation, checked.reason)
            )
        return _decision(True, "deliverd:gate:{}".format(getattr(answer, "id", "")), "")


def send_toolkit_audit(
    deliverd: Any,
    log: Union[str, Mapping[str, Any], Sequence[Mapping[str, Any]], Any],
    flow_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Send the toolkit's audit log to Deliverd's Records.

    ``log`` is what the toolkit wrote: ``AuditLog.export()`` (a dict or its
    JSON), the JSON lines of its file backend, or a list of entries. Each hash
    is recomputed and each link to the entry before is checked; an entry sent
    again is kept once, so sending the whole log again is safe.
    """
    if hasattr(log, "model_dump"):
        log = log.model_dump(mode="json")
    if isinstance(log, str):
        body: Dict[str, Any] = {"content": log}
    elif isinstance(log, Mapping):
        body = {"content": json.dumps(log, default=str)}
    else:
        entries = []
        for e in log:
            if hasattr(e, "model_dump"):
                e = e.model_dump(mode="json")
            entries.append(json.loads(json.dumps(dict(e), default=str)))
        body = {"entries": entries}
    if flow_id:
        body["flowId"] = flow_id
    return deliverd.http.request("POST", "/toolkit/events", body)

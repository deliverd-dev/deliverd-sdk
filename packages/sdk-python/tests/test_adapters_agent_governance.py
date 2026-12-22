"""Microsoft's Agent Governance Toolkit with Deliverd behind ``require_approval``.

The toolkit is not installed here (CI runs Python 3.9 with no dependencies),
so its requests are stood in for by classes with the attributes the handler
reads, named after the real ones in ``agentmesh/governance``. What matters: a
no never comes back approved, a correction is never run as proposed, a wait
that ran out is not approved and says the request is still open, and the
same action asked about twice is one request in Deliverd.
"""

import os
import sys
import unittest
from dataclasses import dataclass, field
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from deliverd.adapters.agent_governance import (  # noqa: E402
    DeliverdApproval,
    send_toolkit_audit,
    toolkit_action_digest,
)
from deliverd.errors import DeliverdTimeoutError  # noqa: E402


@dataclass
class ApprovalRequest:  # agentmesh.governance.approval.ApprovalRequest
    action: str
    rule_name: str
    policy_name: str
    agent_id: str
    context: dict = field(default_factory=dict)
    approvers: List[str] = field(default_factory=list)


@dataclass
class ProtocolApprovalRequest:  # agentmesh.governance.approval_protocol.models.ApprovalRequest
    policy_decision_id: str
    action_digest: str
    agent_id: str
    operation: str
    policy_version: str
    approval_chain_id: str
    approval_chain_version: str
    expires_at: datetime
    subject_id: Optional[str] = None
    target_resource: Optional[str] = None
    approval_request_id: str = "ar_123"

    def presented_canonical(self) -> Dict[str, Any]:
        return {
            "action_digest": self.action_digest,
            "agent_id": self.agent_id,
            "operation": self.operation,
            "policy_version": self.policy_version,
            "expires_at": self.expires_at.isoformat(),
        }


def decision(status: str, **extra: Any) -> Any:
    base = dict(approved=status == "approved", status=status, note=None, decided_by="Dana", id="apr_1", input=None, changes=[])
    base.update(extra)
    return SimpleNamespace(**base)


class FakeDeliverd:
    def __init__(self, answer: Any = None, gate: Any = None, token_ok: bool = True) -> None:
        self.answer = answer
        self.gate_answer = gate
        self.asked: List[Dict[str, Any]] = []
        self.gated: List[Dict[str, Any]] = []
        self.sent: List[Any] = []
        self.decision_tokens = SimpleNamespace(
            verify=lambda token, action, input: SimpleNamespace(ok=token_ok, reason=None if token_ok else "input_mismatch")
        )
        self.http = SimpleNamespace(request=lambda method, path, body: self.sent.append((method, path, body)) or {"batchId": "b1"})

    def approve(self, **kwargs: Any) -> Any:
        self.asked.append(kwargs)
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer

    def gate(self, **kwargs: Any) -> Any:
        self.gated.append(kwargs)
        return self.gate_answer


LEGACY = ApprovalRequest(
    action="payments.transfer",
    rule_name="large-transfer",
    policy_name="payments",
    agent_id="did:agentmesh:payments",
    context={"amount": 4200},
    approvers=["finance-leads", "cfo"],
)


class LegacyHandler(unittest.TestCase):
    def test_files_the_request_bound_to_the_toolkit_decision(self) -> None:
        d = FakeDeliverd(decision("approved", note="Fine."))
        out = DeliverdApproval(d, approver_map={"finance-leads": "finance"}).request_approval(LEGACY)
        self.assertTrue(out.approved)
        self.assertEqual(out.approver, "Dana")
        asked = d.asked[0]
        digest = toolkit_action_digest("did:agentmesh:payments", "payments.transfer", {"amount": 4200})
        self.assertEqual(asked["external_id"], "agt:" + digest)
        self.assertEqual(asked["approvers"], ["finance", "cfo"])
        self.assertEqual(asked["input"], {"amount": 4200})
        self.assertEqual(asked["metadata"]["source"], "agent-governance-toolkit")
        self.assertEqual(asked["metadata"]["toolkit"]["rule"], "large-transfer")
        self.assertEqual(asked["metadata"]["toolkit"]["actionDigest"], digest)
        self.assertIn("Rule large-transfer in payments asks for a person.", asked["description"])

    def test_the_same_action_is_one_request(self) -> None:
        self.assertEqual(
            toolkit_action_digest("a", "x", {"b": 1, "a": 2}), toolkit_action_digest("a", "x", {"a": 2, "b": 1})
        )

    def test_a_no_is_never_approved(self) -> None:
        d = FakeDeliverd(decision("rejected", note="Wrong payee"))
        out = DeliverdApproval(d).request_approval(LEGACY)
        self.assertFalse(out.approved)
        self.assertIn("declined running payments.transfer by Dana", out.reason)

    def test_a_correction_is_not_run_as_proposed(self) -> None:
        d = FakeDeliverd(decision("approved", changes=[{"field": "amount", "from": 4200, "to": 420}]))
        self.assertFalse(DeliverdApproval(d).request_approval(LEGACY).approved)

    def test_a_wait_that_ran_out_says_the_request_is_open(self) -> None:
        d = FakeDeliverd(DeliverdTimeoutError("waited"))
        out = DeliverdApproval(d).request_approval(LEGACY)
        self.assertFalse(out.approved)
        self.assertIn("still open in Deliverd", out.reason)


class ProtocolTransport(unittest.TestCase):
    REQ = ProtocolApprovalRequest(
        policy_decision_id="pd_1",
        action_digest="a" * 64,
        agent_id="did:agentmesh:payments",
        operation="payments.transfer",
        policy_version="2026.12",
        approval_chain_id="chain_1",
        approval_chain_version="3",
        expires_at=datetime(2026, 12, 21, 12, 0, tzinfo=timezone.utc),
        target_resource="acct:42",
    )

    def test_files_under_the_toolkit_request_id_with_its_expiry(self) -> None:
        d = FakeDeliverd(decision("approved"))
        out = DeliverdApproval(d).request_decision(self.REQ)
        self.assertTrue(out.approved)
        asked = d.asked[0]
        self.assertEqual(asked["external_id"], "agt:ar_123")
        self.assertEqual(asked["expires_at"], "2026-12-21T12:00:00+00:00")
        self.assertNotIn("expires_in", asked)
        t = asked["metadata"]["toolkit"]
        self.assertEqual(
            (t["approvalRequestId"], t["policyDecisionId"], t["actionDigest"], t["policyVersion"], t["chainId"], t["chainVersion"]),
            ("ar_123", "pd_1", "a" * 64, "2026.12", "chain_1", "3"),
        )
        self.assertEqual(asked["input"]["target_resource"], "acct:42")

    def test_a_mapped_operation_goes_to_its_gate_and_its_token_is_checked(self) -> None:
        gate = SimpleNamespace(allowed=True, status="allowed", reason=None, changes=[], id="gr_1", decision_token="tok")
        d = FakeDeliverd(gate=gate)
        out = DeliverdApproval(d, actions={"payments.transfer": "finance.transfer"}).request_decision(self.REQ)
        self.assertTrue(out.approved)
        self.assertEqual(d.asked, [])
        self.assertEqual(d.gated[0]["action"], "finance.transfer")
        self.assertEqual(d.gated[0]["external_id"], "agt:ar_123")

    def test_a_token_that_does_not_verify_is_not_approved(self) -> None:
        gate = SimpleNamespace(allowed=True, status="allowed", reason=None, changes=[], id="gr_1", decision_token="tok")
        d = FakeDeliverd(gate=gate, token_ok=False)
        out = DeliverdApproval(d, actions={"payments.transfer": "finance.transfer"}).request_decision(self.REQ)
        self.assertFalse(out.approved)
        self.assertIn("could not be verified (input_mismatch)", out.reason)


class AuditLog(unittest.TestCase):
    def test_sends_the_log_as_written_or_as_entries(self) -> None:
        d = FakeDeliverd()
        send_toolkit_audit(d, '{"entries": []}')
        send_toolkit_audit(d, {"entries": [{"entry_id": "e1"}]})
        send_toolkit_audit(d, [{"entry_id": "e2"}], flow_id="f1")
        self.assertEqual(d.sent[0], ("POST", "/toolkit/events", {"content": '{"entries": []}'}))
        self.assertEqual(d.sent[1][2]["content"], '{"entries": [{"entry_id": "e1"}]}')
        self.assertEqual(d.sent[2], ("POST", "/toolkit/events", {"entries": [{"entry_id": "e2"}], "flowId": "f1"}))


if __name__ == "__main__":
    unittest.main()

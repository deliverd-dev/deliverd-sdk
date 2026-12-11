"""The LangGraph and Deep Agents adapter: a node that asks, and tool calls held
by ``HumanInTheLoopMiddleware``, answered by a person through Deliverd.

Neither LangGraph nor Deep Agents is installed in CI (the package promises no
dependencies), so ``interrupt`` and ``Interrupt`` are stood in for by the
shapes the adapter reads: ``interrupt`` raises to pause, as LangGraph's does
outside a resume, and an interrupt has ``.value`` and ``.id``.

What matters most: a stray resume never approves anything; a node re-run after
a resume does not ask twice; a held call a person declined, or approved only
with changes, is rejected with a reason; a failure to ask raises rather than
resuming; and a partial set of decisions is never handed back.
"""

import asyncio
import os
import sys
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "src"))
sys.path.insert(0, HERE)

import test_adapters as base  # noqa: E402

from deliverd.adapters import langgraph as lg  # noqa: E402
from deliverd.errors import DeliverdError  # noqa: E402

FakeDeliverd = base.FakeDeliverd
AsyncFakeDeliverd = base.AsyncFakeDeliverd
decision = base.decision
timed_out = base.timed_out


class Paused(Exception):
    """What ``langgraph.types.interrupt`` does on a node's first run."""


class FakeApproval:
    def __init__(self, id: str, status: str = "pending", note: Optional[str] = None,
                 approved_input: Optional[Dict[str, Any]] = None, changes: Optional[List[Any]] = None) -> None:
        self.id = id
        self.url = "https://example.test/approve/" + id
        self.status = status
        self.note = note
        self.decided_by = "Dana" if status != "pending" else None
        self.callback_secret = "whsec_1"
        self.data = SimpleNamespace(approved_input=approved_input, changes=changes or [])


class FakeApprovals:
    def __init__(self) -> None:
        self.by_external_id: Dict[str, FakeApproval] = {}
        self.created: List[Dict[str, Any]] = []

    def find_by_external_id(self, external_id: str) -> Optional[FakeApproval]:
        return self.by_external_id.get(external_id)

    def create(self, **kwargs: Any) -> FakeApproval:
        self.created.append(kwargs)
        approval = FakeApproval("apr_{}".format(len(self.created)))
        self.by_external_id[kwargs["external_id"]] = approval
        return approval


class GraphClient:
    def __init__(self) -> None:
        self.approvals = FakeApprovals()


def pausing(value: Dict[str, Any]) -> Any:
    raise Paused(value)


def ask(client: Any, interrupt: Any = pausing, **extra: Any) -> lg.GraphDecision:
    return lg.approve_in_graph(client, interrupt=interrupt, thread_id="t-1", step="refund",
                               title="Refund £420", approvers=["finance"], **extra)


class ApproveInGraph(unittest.TestCase):
    def test_first_run_files_one_request_and_pauses(self) -> None:
        client = GraphClient()
        created: List[Dict[str, Any]] = []
        with self.assertRaises(Paused) as paused:
            ask(client, on_created=created.append)
        self.assertEqual(client.approvals.created[0]["external_id"], "langgraph:t-1:refund")
        self.assertEqual(client.approvals.created[0]["metadata"]["langgraph"], {"thread_id": "t-1", "step": "refund"})
        self.assertIn("expires_at", client.approvals.created[0])
        self.assertEqual(paused.exception.args[0]["deliverd"]["approval_id"], "apr_1")
        self.assertEqual(created[0]["callback_secret"], "whsec_1")

    def test_rerun_after_decision_does_not_ask_again_or_pause(self) -> None:
        client = GraphClient()
        with self.assertRaises(Paused):
            ask(client)
        client.approvals.by_external_id["langgraph:t-1:refund"].status = "approved"
        result = ask(client, input={"amount": 420})
        self.assertTrue(result.approved)
        self.assertEqual(result.input, {"amount": 420})
        self.assertEqual(len(client.approvals.created), 1)

    def test_a_stray_resume_never_approves(self) -> None:
        client = GraphClient()
        # LangGraph's interrupt returns the resume value on a resumed run; this
        # one claims approval while the request is still pending.
        result = ask(client, interrupt=lambda value: {"status": "approved"})
        self.assertFalse(result.approved)
        self.assertEqual(result.status, "pending")
        self.assertIsNone(result.input)

    def test_approved_input_with_corrections_wins(self) -> None:
        client = GraphClient()
        client.approvals.by_external_id["langgraph:t-1:refund"] = FakeApproval(
            "apr_9", "approved", approved_input={"amount": 400}, changes=[{"field": "amount", "from": 420, "to": 400}])
        result = ask(client, input={"amount": 420})
        self.assertEqual(result.input, {"amount": 400})
        self.assertEqual(result.changes[0]["to"], 400)

    def test_rejected_carries_the_note(self) -> None:
        client = GraphClient()
        client.approvals.by_external_id["langgraph:t-1:refund"] = FakeApproval("apr_2", "rejected", note="Too large")
        result = ask(client)
        self.assertFalse(result.approved)
        self.assertEqual(result.note, "Too large")

    def test_step_with_colon_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            lg.approve_in_graph(GraphClient(), interrupt=pausing, thread_id="t", step="a:b", title="x")

    def test_async_variant(self) -> None:
        client = GraphClient()
        client.approvals.by_external_id["langgraph:t-1:refund"] = FakeApproval("apr_3", "approved")
        result = asyncio.run(lg.approve_in_graph_async(client, interrupt=pausing, thread_id="t-1",
                                                       step="refund", title="Refund"))
        self.assertTrue(result.approved)


class ResumeFromCallback(unittest.TestCase):
    def envelope(self, event: str = "approval.approved", external_id: str = "langgraph:t-1:refund", **data: Any) -> Any:
        return SimpleNamespace(event=event, request_type="approval", request_id="apr_1",
                               data={"externalId": external_id, **data})

    def test_reads_thread_and_step(self) -> None:
        resume = lg.resume_from_callback(self.envelope(status="approved"))
        assert resume is not None
        self.assertEqual((resume.thread_id, resume.step), ("t-1", "refund"))
        self.assertEqual(resume.value, {"approval_id": "apr_1", "status": "approved"})

    def test_thread_ids_with_colons_survive(self) -> None:
        resume = lg.resume_from_callback(self.envelope(external_id="langgraph:org:42:refund"))
        assert resume is not None
        self.assertEqual(resume.thread_id, "org:42")

    def test_ignores_questions_other_requests_and_other_prefixes(self) -> None:
        self.assertIsNone(lg.resume_from_callback(self.envelope(event="approval.question")))
        self.assertIsNone(lg.resume_from_callback(self.envelope(external_id="strands:abc")))
        other = SimpleNamespace(event="review.approved", request_type="review", request_id="r", data={})
        self.assertIsNone(lg.resume_from_callback(other))


# ── HumanInTheLoopMiddleware ─────────────────────────────────────────────


class Interrupt:
    """``langgraph.types.Interrupt``: ``value`` and ``id``."""

    def __init__(self, value: Any, id: str) -> None:
        self.value = value
        self.id = id


def held(*calls: Any, id: str = "int_1") -> Interrupt:
    return Interrupt({
        "action_requests": [{"name": name, "args": args, "description": "held"} for name, args in calls],
        "review_configs": [{"action_name": name, "allowed_decisions": ["approve", "edit", "reject"]} for name, _ in calls],
    }, id)


REFUND = ("issue_refund", {"order_id": "1042", "amount": 420})
EMAIL = ("send_email", {"to": "c@example.test"})


class AnswerInterrupts(unittest.TestCase):
    def test_approved_calls_resume_flat(self) -> None:
        client = FakeDeliverd()
        answer = lg.answer_interrupts(client, [held(REFUND, EMAIL)], thread_id="t-1", approvers=["finance"])
        self.assertTrue(answer.complete)
        self.assertEqual(answer.resume, {"decisions": [{"type": "approve"}, {"type": "approve"}]})
        self.assertEqual([a["external_id"] for a in client.asked],
                         ["deepagents:t-1:int_1:0", "deepagents:t-1:int_1:1"])
        self.assertEqual(client.asked[0]["approvers"], ["finance"])
        self.assertNotIn("editable_fields", client.asked[0])

    def test_declined_is_rejected_with_the_persons_words(self) -> None:
        client = FakeDeliverd(lambda kw: decision(False, note="Wrong customer"))
        answer = lg.answer_interrupts(client, [held(REFUND)], thread_id="t-1")
        assert answer.resume is not None
        only = answer.resume["decisions"][0]
        self.assertEqual(only["type"], "reject")
        self.assertIn("Wrong customer", only["message"])
        self.assertIn("int_1:0", answer.reasons)

    def test_approved_only_with_changes_is_rejected_not_run(self) -> None:
        client = FakeDeliverd(lambda kw: decision(True, changes=[{"field": "amount", "from": 420, "to": 400}]))
        answer = lg.answer_interrupts(client, [held(REFUND)], thread_id="t-1")
        assert answer.resume is not None
        self.assertEqual(answer.resume["decisions"][0]["type"], "reject")
        self.assertIn("400", answer.resume["decisions"][0]["message"])

    def test_undecided_hands_back_nothing(self) -> None:
        client = FakeDeliverd(lambda kw: decision(True) if kw["external_id"].endswith(":0") else timed_out(kw))
        answer = lg.answer_interrupts(client, [held(REFUND, EMAIL)], thread_id="t-1", timeout="1m")
        self.assertFalse(answer.complete)
        self.assertIsNone(answer.resume)
        self.assertEqual(answer.pending, ["int_1:1"])

    def test_a_failure_to_ask_raises(self) -> None:
        def broken(kw: Dict[str, Any]) -> Any:
            raise DeliverdError(503, "unavailable", "Deliverd is unreachable")
        with self.assertRaises(DeliverdError):
            lg.answer_interrupts(FakeDeliverd(broken), [held(REFUND)], thread_id="t-1")

    def test_several_interrupts_resume_keyed_by_id(self) -> None:
        answer = lg.answer_interrupts(FakeDeliverd(), [held(REFUND, id="a"), held(EMAIL, id="b")], thread_id="t-1")
        self.assertEqual(answer.resume, {"a": {"decisions": [{"type": "approve"}]},
                                         "b": {"decisions": [{"type": "approve"}]}})

    def test_actions_go_to_the_gate(self) -> None:
        client = FakeDeliverd()
        lg.answer_interrupts(client, [held(REFUND)], thread_id="t-1", actions={"issue_refund": "refund.issue"})
        self.assertEqual(client.gated[0]["action"], "refund.issue")
        self.assertEqual(client.asked, [])

    def test_an_interrupt_without_action_requests_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            lg.answer_interrupts(FakeDeliverd(), [Interrupt({"question": "?"}, "x")], thread_id="t-1")

    def test_thread_id_is_required(self) -> None:
        with self.assertRaises(ValueError):
            lg.answer_interrupts(FakeDeliverd(), [held(REFUND)], thread_id="")

    def test_dict_interrupts_are_read_too(self) -> None:
        raw = {"value": held(REFUND).value, "id": "d1"}
        answer = lg.answer_interrupts(FakeDeliverd(), [raw], thread_id="t-1")
        self.assertEqual(answer.resume, {"decisions": [{"type": "approve"}]})

    def test_async_asks_together(self) -> None:
        client = AsyncFakeDeliverd()
        answer = asyncio.run(lg.answer_interrupts_async(client, [held(REFUND, EMAIL)], thread_id="t-1"))
        self.assertEqual(len(answer.resume["decisions"]), 2)  # type: ignore[index]


if __name__ == "__main__":
    unittest.main()


class TrackNodeTest(unittest.TestCase):
    def test_a_node_is_a_step_and_its_numbers_go_on_the_card(self):
        from deliverd import Deliverd, DevelopmentOptions
        from deliverd.adapters.langgraph import track_node

        c = Deliverd(mode="development", development=DevelopmentOptions(log=False))
        flow = c.flows.create(title="Design system check")
        sent = []
        real = flow._http.request

        def watch(method, path, body=None, **kw):
            if path.endswith("/steps"):
                sent.append(body)
            return real(method, path, body=body, **kw)

        flow._http.request = watch

        def baseline(state, config=None):
            return {"findings": [1, 2, 3]}

        node = track_node(flow, baseline, builder_step_id="s2", describe=lambda s, out: {"metric": (len(out["findings"]), "findings"), "writes": ["reports/"]})
        self.assertEqual(node({"x": 1}), {"findings": [1, 2, 3]})
        self.assertEqual(node.__name__, "baseline")
        self.assertEqual([b["status"] for b in sent], ["running", "done"])
        self.assertEqual(sent[1]["key"], "baseline")
        self.assertEqual(sent[1]["builderStepId"], "s2")
        self.assertEqual(sent[1]["metric"], {"value": 3, "label": "findings"})
        self.assertEqual(sent[1]["writes"], ["reports/"])

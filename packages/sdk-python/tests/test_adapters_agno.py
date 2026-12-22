"""The Agno adapter: the calls a paused Agno run waits on, confirmed by a person
through Deliverd.

Agno is not installed in CI (the package promises no dependencies), so it is
stood in for by classes with the attributes the adapter reads, named after
Agno's own: ``RunOutput`` with ``is_paused``, ``run_id`` and
``active_requirements``; ``RunRequirement`` with ``needs_confirmation``,
``tool_execution``, ``confirm()`` and ``reject()``; ``ToolExecution`` with
``tool_call_id``, ``tool_name``, ``tool_args`` and ``confirmation_note``.

What matters most: a call a person declined is never confirmed; a failure to
ask never reads as permission; the model is told why; an undecided call is left
paused, not refused.
"""

import os
import sys
import unittest
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "src"))
sys.path.insert(0, HERE)

import test_adapters as base  # noqa: E402

from deliverd.adapters import agno  # noqa: E402
from deliverd.errors import DeliverdError  # noqa: E402

FakeDeliverd = base.FakeDeliverd
AsyncFakeDeliverd = base.AsyncFakeDeliverd
decision = base.decision
timed_out = base.timed_out
run = base.run


class ToolExecution:
    def __init__(self, tool_name: str, tool_args: Optional[Dict[str, Any]] = None, tool_call_id: Optional[str] = "call_1") -> None:
        self.tool_name = tool_name
        self.tool_args = tool_args or {}
        self.tool_call_id = tool_call_id
        self.confirmed: Optional[bool] = None
        self.confirmation_note: Optional[str] = None


class RunRequirement:
    def __init__(self, tool: ToolExecution, needs_confirmation: bool = True) -> None:
        self.tool_execution = tool
        self.needs_confirmation = needs_confirmation
        self.answer: Optional[str] = None

    def confirm(self) -> None:
        self.answer = "confirmed"
        self.tool_execution.confirmed = True

    def reject(self) -> None:
        self.answer = "rejected"
        self.tool_execution.confirmed = False


class RunOutput:
    def __init__(self, requirements: List[RunRequirement], run_id: str = "run_7", content: str = "") -> None:
        self.run_id = run_id
        self.requirements = requirements
        self.content = content

    @property
    def active_requirements(self) -> List[RunRequirement]:
        return [r for r in self.requirements if r.answer is None]

    @property
    def is_paused(self) -> bool:
        return bool(self.active_requirements)


class FakeAgent:
    """``Agent.run`` pauses once on the calls given, then finishes."""

    def __init__(self, *tools: ToolExecution) -> None:
        self.tools = tools
        self.continued: List[RunOutput] = []

    def run(self, input: Any, **kwargs: Any) -> RunOutput:
        return RunOutput([RunRequirement(t) for t in self.tools])

    def continue_run(self, run_response: RunOutput) -> RunOutput:
        self.continued.append(run_response)
        ran = [r.tool_execution.tool_name for r in run_response.requirements if r.answer == "confirmed"]
        return RunOutput([], content="ran: " + ",".join(ran))

    async def arun(self, input: Any, **kwargs: Any) -> RunOutput:
        return self.run(input, **kwargs)

    async def acontinue_run(self, run_response: RunOutput) -> RunOutput:
        return self.continue_run(run_response)


REFUND = {"order_id": "1042", "amount": 420}


class AgnoAnswer(unittest.TestCase):
    def test_an_approved_call_is_confirmed_and_asked_once_by_run_and_call(self):
        deliverd = FakeDeliverd()
        response = RunOutput([RunRequirement(ToolExecution("issue_refund", REFUND))])
        resolution = agno.answer_requirements(response, deliverd, approvers=["finance"])
        self.assertTrue(resolution.complete)
        self.assertEqual(response.requirements[0].answer, "confirmed")
        self.assertEqual(len(deliverd.asked), 1)
        self.assertEqual(deliverd.asked[0]["external_id"], "agno:run_7:call_1")
        self.assertEqual(deliverd.asked[0]["approvers"], ["finance"])

    def test_a_declined_call_is_rejected_with_the_persons_words_for_the_model(self):
        deliverd = FakeDeliverd(lambda kw: decision(False, note="Wrong customer"))
        response = RunOutput([RunRequirement(ToolExecution("issue_refund", REFUND))])
        resolution = agno.answer_requirements(response, deliverd)
        req = response.requirements[0]
        self.assertEqual(req.answer, "rejected")
        self.assertIn("Wrong customer", req.tool_execution.confirmation_note or "")
        self.assertIn("call_1", resolution.reasons)

    def test_a_call_approved_with_changes_is_not_run_as_proposed(self):
        deliverd = FakeDeliverd(lambda kw: decision(True, changes=[{"field": "amount", "from": 420, "to": 40}]))
        response = RunOutput([RunRequirement(ToolExecution("issue_refund", REFUND))])
        agno.answer_requirements(response, deliverd)
        self.assertEqual(response.requirements[0].answer, "rejected")

    def test_a_wait_that_runs_out_leaves_the_call_paused(self):
        response = RunOutput([RunRequirement(ToolExecution("issue_refund", REFUND))])
        resolution = agno.answer_requirements(response, FakeDeliverd(timed_out), timeout="1s")
        self.assertFalse(resolution.complete)
        self.assertEqual(resolution.pending, ["call_1"])
        self.assertIsNone(response.requirements[0].answer)

    def test_a_failure_to_ask_raises_and_confirms_nothing(self):
        def broken(kw: Dict[str, Any]) -> Any:
            raise DeliverdError(503, "unavailable", "Deliverd is down.")

        response = RunOutput([RunRequirement(ToolExecution("issue_refund", REFUND))])
        with self.assertRaises(DeliverdError):
            agno.answer_requirements(response, FakeDeliverd(broken))
        self.assertIsNone(response.requirements[0].answer)

    def test_requirements_that_need_no_confirmation_are_left_alone(self):
        other = RunRequirement(ToolExecution("ask_user"), needs_confirmation=False)
        response = RunOutput([other])
        deliverd = FakeDeliverd()
        agno.answer_requirements(response, deliverd)
        self.assertEqual(deliverd.asked, [])
        self.assertIsNone(other.answer)

    def test_when_lets_calls_that_need_nobody_through(self):
        deliverd = FakeDeliverd()
        response = RunOutput([RunRequirement(ToolExecution("lookup_order", {"order_id": "1"}))])
        agno.answer_requirements(response, deliverd, when=lambda tool, args: tool == "issue_refund")
        self.assertEqual(deliverd.asked, [])
        self.assertEqual(response.requirements[0].answer, "confirmed")

    def test_older_agno_with_tools_requiring_confirmation_is_read_too(self):
        class OldOutput:
            run_id = "r1"
            is_paused = True

            def __init__(self) -> None:
                self.tools_requiring_confirmation = [ToolExecution("issue_refund", REFUND, tool_call_id="c9")]

        old = OldOutput()
        agno.answer_requirements(old, FakeDeliverd(lambda kw: decision(False, note="No")))
        self.assertFalse(old.tools_requiring_confirmation[0].confirmed)


class AgnoRun(unittest.TestCase):
    def test_the_run_continues_once_everything_is_answered(self):
        agent = FakeAgent(ToolExecution("issue_refund", REFUND))
        out = agno.run_with_deliverd_approvals(agent, "Refund 1042", FakeDeliverd())
        self.assertEqual(out.content, "ran: issue_refund")
        self.assertEqual(len(agent.continued), 1)

    def test_a_declined_call_does_not_run(self):
        agent = FakeAgent(ToolExecution("issue_refund", REFUND))
        out = agno.run_with_deliverd_approvals(agent, "Refund 1042", FakeDeliverd(lambda kw: decision(False)))
        self.assertEqual(out.content, "ran: ")

    def test_an_undecided_call_returns_the_run_still_paused(self):
        agent = FakeAgent(ToolExecution("issue_refund", REFUND))
        out = agno.run_with_deliverd_approvals(agent, "Refund 1042", FakeDeliverd(timed_out), timeout="1s")
        self.assertTrue(out.is_paused)
        self.assertEqual(agent.continued, [])

    def test_async_runs_the_same_way(self):
        agent = FakeAgent(ToolExecution("issue_refund", REFUND))
        out = run(agno.run_with_deliverd_approvals_async(agent, "Refund 1042", AsyncFakeDeliverd()))
        self.assertEqual(out.content, "ran: issue_refund")


if __name__ == "__main__":
    unittest.main()

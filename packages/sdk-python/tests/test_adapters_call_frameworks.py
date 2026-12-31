"""The smolagents, DSPy, Browser Use and LiveKit Agents adapters: a tool call
that waits for a person inside the call itself.

None of the four pauses a run for approval, so each adapter asks where the
function is called and waits there. None of them is installed in CI — the
package promises no dependencies — so smolagents' and DSPy's ``Tool`` and
LiveKit's ``ToolError`` are stood in for by classes with the attributes the
adapters read. Browser Use needs no stand-in: its adapter wraps a plain
function. The shapes are held to the installed packages by the ``Real*`` tests
at the bottom, which run wherever those are installed and say plainly that they
skipped where they are not.

What matters most, in order: a call a person declined never runs; a failure to
ask never reads as permission; a call nobody decided in time does not run; and
the model is told why.
"""

import asyncio
import importlib.util
import os
import sys
import types
import unittest
from typing import Any, Dict, List, Optional
from unittest import mock

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "src"))
sys.path.insert(0, HERE)

import test_adapters as base  # noqa: E402

from deliverd.adapters import browser_use as bu  # noqa: E402
from deliverd.adapters import dspy as dsp  # noqa: E402
from deliverd.adapters import livekit as lk  # noqa: E402
from deliverd.adapters import smolagents as smol  # noqa: E402
from deliverd.adapters._shared import CallIds, ToolNotApproved, arguments_of  # noqa: E402
from deliverd.errors import DeliverdError  # noqa: E402

FakeDeliverd = base.FakeDeliverd
AsyncFakeDeliverd = base.AsyncFakeDeliverd
decision = base.decision
gate_decision = base.gate_decision
timed_out = base.timed_out
run = base.run


def declined(kw: Dict[str, Any]) -> Any:
    return decision(False, note="Over the limit")


def unreachable(kw: Dict[str, Any]) -> Any:
    raise DeliverdError("Deliverd could not be reached.")


# ── what they share ───────────────────────────────────────────────────────


class Shared(unittest.TestCase):
    def test_call_ids_are_fresh_per_wrapper_and_count_within_one(self):
        a, b = CallIds("x:"), CallIds("x:")
        first, second = a.next(), a.next()
        self.assertTrue(first.startswith("x:") and first.endswith(":1") and second.endswith(":2"))
        self.assertNotEqual(first.rsplit(":", 1)[0], b.next().rsplit(":", 1)[0])

    def test_arguments_leave_out_self_and_what_skip_names(self):
        def tool(self: Any, context: Any, order_id: str, amount: int = 5, **extra: Any) -> None: ...

        got = arguments_of(tool, ("me", "ctx", "1042"), {"note": "n"}, skip=lambda name, value: value == "ctx")
        self.assertEqual(got, {"order_id": "1042", "note": "n"})


# ── smolagents ────────────────────────────────────────────────────────────


class SmolTool:
    """``smolagents.Tool``: ``__call__`` runs ``setup`` once, then ``forward``."""

    skip_forward_signature_validation = False

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self.is_initialized = False

    def setup(self) -> None:
        self.is_initialized = True

    def __call__(self, *args: Any, sanitize_inputs_outputs: bool = False, **kwargs: Any) -> Any:
        if not self.is_initialized:
            self.setup()
        return self.forward(*args, **kwargs)


class Refund(SmolTool):
    name = "issue_refund"
    description = "Refund an order."
    inputs = {"order_id": {"type": "string", "description": "the order"}, "amount": {"type": "integer", "description": "cents"}}
    output_type = "string"

    def __init__(self) -> None:
        super().__init__()
        self.ran: List[Any] = []

    def forward(self, order_id: str, amount: int) -> str:
        self.ran.append((order_id, amount))
        return "refunded"


class WithFakeSmolagents(unittest.TestCase):
    def setUp(self) -> None:
        module = types.ModuleType("smolagents")
        module.Tool = SmolTool  # type: ignore[attr-defined]
        patcher = mock.patch.dict(sys.modules, {"smolagents": module})
        patcher.start()
        self.addCleanup(patcher.stop)
        smol._approved_tool_class = None
        self.addCleanup(setattr, smol, "_approved_tool_class", None)


class SmolagentsTools(WithFakeSmolagents):
    def test_an_approved_call_runs_and_keeps_the_tools_face(self):
        deliverd, inner = FakeDeliverd(), Refund()
        tool = smol.deliverd_tool(inner, deliverd, approvers=["finance"])
        self.assertEqual((tool.name, tool.inputs, tool.output_type), (inner.name, inner.inputs, "string"))
        self.assertTrue(tool.skip_forward_signature_validation)
        self.assertEqual(tool(order_id="1042", amount=500), "refunded")
        self.assertEqual(inner.ran, [("1042", 500)])
        asked = deliverd.asked[0]
        self.assertEqual(asked["input"], {"order_id": "1042", "amount": 500})
        self.assertEqual(asked["approvers"], ["finance"])
        self.assertTrue(asked["external_id"].startswith("smolagents:"))

    def test_a_declined_call_raises_why_and_never_runs(self):
        inner = Refund()
        tool = smol.deliverd_tool(inner, FakeDeliverd(declined))
        with self.assertRaises(ToolNotApproved) as raised:
            tool("1042", 500)
        self.assertEqual(inner.ran, [])
        self.assertIn("Over the limit", str(raised.exception))
        self.assertIn("Do not retry", str(raised.exception))

    def test_a_failure_to_ask_is_a_refusal(self):
        inner = Refund()
        with self.assertRaises(ToolNotApproved) as raised:
            smol.deliverd_tool(inner, FakeDeliverd(unreachable))({"order_id": "1", "amount": 1})
        self.assertEqual(inner.ran, [])
        self.assertIn("could not be asked for", str(raised.exception))

    def test_nobody_deciding_in_time_does_not_run_it(self):
        inner = Refund()
        with self.assertRaises(ToolNotApproved) as raised:
            smol.deliverd_tool(inner, FakeDeliverd(timed_out), timeout="1m")(order_id="1", amount=1)
        self.assertTrue(raised.exception.pending)
        self.assertEqual(inner.ran, [])

    def test_when_lets_other_calls_through_and_actions_go_to_the_gate(self):
        deliverd = FakeDeliverd(gate=lambda kw: gate_decision(False, reason="Over £100"))
        tools = smol.deliverd_tools([Refund()], deliverd, when=lambda tool, args: False)
        self.assertEqual(tools[0](order_id="1", amount=1), "refunded")
        self.assertEqual(deliverd.asked, [])
        gated = smol.deliverd_tool(Refund(), deliverd, actions={"issue_refund": "finance.refund"})
        with self.assertRaises(ToolNotApproved):
            gated(order_id="1", amount=1)
        self.assertEqual(deliverd.gated[0]["action"], "finance.refund")


class Executor:
    def __init__(self) -> None:
        self.ran: List[str] = []
        self.tools: Dict[str, Any] = {}

    def __call__(self, code: str) -> str:
        self.ran.append(code)
        return "output"

    def send_tools(self, tools: Dict[str, Any]) -> None:
        self.tools = tools


class SmolagentsCode(unittest.TestCase):
    def agent(self) -> Any:
        return types.SimpleNamespace(python_executor=Executor())

    def test_a_block_runs_only_on_a_yes_and_the_person_sees_the_code(self):
        agent, deliverd = self.agent(), FakeDeliverd()
        inner = agent.python_executor
        smol.approve_code_actions(agent, deliverd)
        self.assertEqual(agent.python_executor("print(1)"), "output")
        self.assertEqual(inner.ran, ["print(1)"])
        self.assertIn("print(1)", deliverd.asked[0]["description"])
        agent.python_executor.send_tools({"a": 1})  # everything else reaches the executor
        self.assertEqual(inner.tools, {"a": 1})

    def test_a_declined_block_does_not_run(self):
        agent = self.agent()
        inner = agent.python_executor
        smol.approve_code_actions(agent, FakeDeliverd(declined), when=lambda code: "refund(" in code)
        self.assertEqual(agent.python_executor("final_answer(1)"), "output")
        with self.assertRaises(ToolNotApproved) as raised:
            agent.python_executor("refund(1042)")
        self.assertEqual(inner.ran, ["final_answer(1)"])
        self.assertIn("this code block", str(raised.exception))

    def test_wrapping_twice_asks_once(self):
        agent, deliverd = self.agent(), FakeDeliverd()
        smol.approve_code_actions(agent, deliverd)
        smol.approve_code_actions(agent, deliverd)
        agent.python_executor("x = 1")
        self.assertEqual(len(deliverd.asked), 1)

    def test_an_agent_without_an_executor_is_refused(self):
        with self.assertRaises(TypeError):
            smol.approve_code_actions(types.SimpleNamespace(), FakeDeliverd())


# ── DSPy ──────────────────────────────────────────────────────────────────


class DspyTool:
    """``dspy.Tool``: a function, its name, description and argument schema."""

    def __init__(self, func: Any, name: Optional[str] = None, desc: Optional[str] = None, args: Any = None, arg_types: Any = None, arg_desc: Any = None) -> None:
        self.func = func
        self.name = name or func.__name__
        self.desc = desc or (func.__doc__ or "")
        self.args = args if args is not None else {"order_id": {"type": "string"}}
        self.arg_types = arg_types or {}
        self.arg_desc = arg_desc

    def __call__(self, **kwargs: Any) -> Any:
        return self.func(**kwargs)

    async def acall(self, **kwargs: Any) -> Any:
        result = self.func(**kwargs)
        return await result if asyncio.iscoroutine(result) else result


class DSPy(unittest.TestCase):
    def setUp(self) -> None:
        module = types.ModuleType("dspy")
        module.Tool = DspyTool  # type: ignore[attr-defined]
        patcher = mock.patch.dict(sys.modules, {"dspy": module})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.ran: List[Any] = []

    def refund(self) -> Any:
        ran = self.ran

        def issue_refund(order_id: str) -> str:
            """Refund an order."""
            ran.append(order_id)
            return "refunded"

        return issue_refund

    def test_an_approved_call_runs_under_the_same_name_and_schema(self):
        deliverd = FakeDeliverd()
        tool = dsp.deliverd_tool(self.refund(), deliverd, approvers=["finance"])
        self.assertEqual((tool.name, tool.desc, tool.args), ("issue_refund", "Refund an order.", {"order_id": {"type": "string"}}))
        self.assertEqual(tool(order_id="1042"), "refunded")
        self.assertEqual(self.ran, ["1042"])
        self.assertEqual(deliverd.asked[0]["input"], {"order_id": "1042"})
        self.assertTrue(deliverd.asked[0]["external_id"].startswith("dspy:"))

    def test_a_declined_call_returns_why_for_the_trajectory(self):
        tool = dsp.deliverd_tool(self.refund(), FakeDeliverd(declined))
        result = tool(order_id="1042")
        self.assertEqual(self.ran, [])
        self.assertIn("Over the limit", result)

    def test_on_refusal_raise(self):
        tool = dsp.deliverd_tools([DspyTool(self.refund())], FakeDeliverd(unreachable), on_refusal="raise")[0]
        with self.assertRaises(ToolNotApproved):
            tool(order_id="1")
        self.assertEqual(self.ran, [])
        with self.assertRaises(ValueError):
            dsp.deliverd_tool(self.refund(), FakeDeliverd(), on_refusal="ignore")

    def test_an_async_tool_gets_an_async_wrapper(self):
        ran = self.ran

        async def lookup(order_id: str) -> str:
            ran.append(order_id)
            return "found"

        tool = dsp.deliverd_tool(lookup, AsyncFakeDeliverd())
        self.assertEqual(run(tool.acall(order_id="7")), "found")
        refused = dsp.deliverd_tool(lookup, AsyncFakeDeliverd(declined))
        self.assertIn("Over the limit", run(refused.acall(order_id="8")))
        self.assertEqual(ran, ["7"])


# ── Browser Use ───────────────────────────────────────────────────────────


class Tools:
    """``browser_use.Tools``: ``action(description)`` registers a function."""

    def __init__(self) -> None:
        self.functions: Dict[str, Any] = {}

    def action(self, description: str = "") -> Any:
        def register(fn: Any) -> Any:
            self.functions[fn.__name__] = fn
            return fn

        return register


class BrowserUse(unittest.TestCase):
    def test_an_approved_action_runs_and_keeps_its_signature(self):
        ran: List[Any] = []
        deliverd = FakeDeliverd()

        @bu.deliverd_action(deliverd, approvers=["claims"])
        def submit_claim(claim_id: str, amount: float) -> str:
            """Submit the claim."""
            ran.append(claim_id)
            return "submitted"

        import inspect

        self.assertEqual(list(inspect.signature(submit_claim).parameters), ["claim_id", "amount"])
        self.assertEqual(submit_claim.__name__, "submit_claim")
        self.assertEqual(run(submit_claim("1042", amount=50.0)), "submitted")
        self.assertEqual(ran, ["1042"])
        self.assertEqual(deliverd.asked[0]["input"], {"claim_id": "1042", "amount": 50.0})
        self.assertTrue(deliverd.asked[0]["external_id"].startswith("browser-use:"))

    def test_a_declined_or_unaskable_action_returns_why_and_never_runs(self):
        ran: List[Any] = []
        for answer in (declined, unreachable):

            @bu.deliverd_action(AsyncFakeDeliverd(answer))
            async def pay(amount: float) -> str:
                ran.append(amount)
                return "paid"

            self.assertNotEqual(run(pay(10)), "paid")
        self.assertEqual(ran, [])

    def test_ask_a_person_registers_an_action_and_answers_plainly(self):
        tools = Tools()
        yes = bu.add_ask_a_person(tools, FakeDeliverd(), approvers=["claims"])
        self.assertIn("ask_a_person", tools.functions)
        self.assertIn("ask_a_person", yes.instructions)
        answer = run(tools.functions["ask_a_person"]("Pay £50 on the portal", "Card ending 4242"))
        self.assertTrue(answer.startswith("APPROVED"))
        tools = Tools()
        deliverd = FakeDeliverd(declined)
        bu.add_ask_a_person(tools, deliverd)
        answer = run(tools.functions["ask_a_person"]("Pay £50 on the portal"))
        self.assertTrue(answer.startswith("NOT APPROVED"))
        self.assertIn('the step "Pay £50 on the portal"', answer)
        self.assertEqual(deliverd.asked[0]["title"], "Pay £50 on the portal")


# ── LiveKit Agents ────────────────────────────────────────────────────────


class FakeToolError(Exception):
    pass


class RunContext:
    """``livekit.agents.RunContext``: the call, the session, and ``update``."""

    def __init__(self, call_id: Optional[str] = "call_7") -> None:
        self.function_call = types.SimpleNamespace(call_id=call_id)
        self.session = object()
        self.updates: List[str] = []

    async def update(self, message: str) -> None:
        self.updates.append(message)


class LiveKit(unittest.TestCase):
    def setUp(self) -> None:
        agents = types.ModuleType("livekit.agents")
        agents.ToolError = FakeToolError  # type: ignore[attr-defined]
        root = types.ModuleType("livekit")
        root.agents = agents  # type: ignore[attr-defined]
        patcher = mock.patch.dict(sys.modules, {"livekit": root, "livekit.agents": agents})
        patcher.start()
        self.addCleanup(patcher.stop)

    def support(self, deliverd: Any, **options: Any) -> Any:
        ran: List[Any] = []

        class Support:
            @lk.deliverd_approval(deliverd, approvers=["supervisors"], **options)
            async def issue_refund(self, context: RunContext, order_id: str, amount: float) -> str:
                """Refund an order."""
                ran.append(order_id)
                return "refunded"

        Support.ran = ran  # type: ignore[attr-defined]
        return Support()

    def test_an_approved_call_runs_keyed_by_the_call_id_and_the_caller_is_held(self):
        deliverd = AsyncFakeDeliverd()
        agent, context = self.support(deliverd), RunContext()
        self.assertEqual(run(agent.issue_refund(context, "1042", amount=20.0)), "refunded")
        self.assertEqual(agent.ran, ["1042"])
        self.assertEqual(deliverd.asked[0]["external_id"], "livekit:call_7")
        self.assertEqual(deliverd.asked[0]["input"], {"order_id": "1042", "amount": 20.0})
        self.assertEqual(context.updates, [lk.DEFAULT_HOLD_MESSAGE])

    def test_a_declined_call_raises_a_tool_error_with_why(self):
        agent = self.support(FakeDeliverd(declined))
        with self.assertRaises(FakeToolError) as raised:
            run(agent.issue_refund(RunContext(), "1042", 20.0))
        self.assertEqual(agent.ran, [])
        self.assertIn("Over the limit", str(raised.exception))

    def test_a_failure_to_ask_is_a_refusal(self):
        agent = self.support(AsyncFakeDeliverd(unreachable))
        with self.assertRaises(FakeToolError):
            run(agent.issue_refund(RunContext(), "1042", 20.0))
        self.assertEqual(agent.ran, [])

    def test_no_hold_message_holds_the_turn_and_a_call_not_selected_says_nothing(self):
        context = RunContext()
        run(self.support(AsyncFakeDeliverd(), hold_message=None).issue_refund(context, "1", 1.0))
        self.assertEqual(context.updates, [])
        deliverd = AsyncFakeDeliverd()
        run(self.support(deliverd, when=lambda tool, args: args["amount"] > 100).issue_refund(context, "1", 1.0))
        self.assertEqual((context.updates, deliverd.asked), ([], []))

    def test_without_a_call_id_it_still_gets_a_key_of_its_own(self):
        deliverd = AsyncFakeDeliverd()
        run(self.support(deliverd).issue_refund(RunContext(call_id=None), "1", 1.0))
        self.assertTrue(deliverd.asked[0]["external_id"].startswith("livekit:"))
        self.assertNotEqual(deliverd.asked[0]["external_id"], "livekit:None")


# ── the real packages, where they are installed ───────────────────────────


@unittest.skipUnless(importlib.util.find_spec("smolagents") is not None, "smolagents is not installed; the shapes were not checked here")
class RealSmolagents(unittest.TestCase):
    def test_a_code_agent_runs_an_approved_call_and_not_a_declined_one(self):
        from smolagents import CodeAgent, tool
        from smolagents.models import ChatMessage, MessageRole, Model

        smol._approved_tool_class = None
        ran: List[Any] = []

        @tool
        def issue_refund(order_id: str, amount: int) -> str:
            """Refund an order.

            Args:
                order_id: the order
                amount: the amount in cents
            """
            ran.append(order_id)
            return "refunded"

        class Scripted(Model):
            def __init__(self, replies: List[str]) -> None:
                super().__init__(model_id="scripted")
                self.replies = list(replies)

            def generate(self, messages: Any, **kwargs: Any) -> Any:
                return ChatMessage(role=MessageRole.ASSISTANT, content=self.replies.pop(0))

        steps = [
            'Thought: refund\n<code>\nprint(issue_refund(order_id="1042", amount=500))\n</code>',
            'Thought: done\n<code>\nfinal_answer("ok")\n</code>',
        ]
        agent = CodeAgent(tools=smol.deliverd_tools([issue_refund], FakeDeliverd()), model=Scripted(steps), max_steps=3)
        agent.run("Refund 1042")
        self.assertEqual(ran, ["1042"])
        deliverd = FakeDeliverd(declined)
        agent = CodeAgent(tools=[issue_refund], model=Scripted(steps), max_steps=3)
        smol.approve_code_actions(agent, deliverd, when=lambda code: "issue_refund(" in code)
        agent.run("Refund 1042")
        self.assertEqual(ran, ["1042"])
        self.assertIn("Over the limit", str(agent.memory.steps[1].error))


@unittest.skipUnless(importlib.util.find_spec("dspy") is not None, "dspy is not installed; the shapes were not checked here")
class RealDSPy(unittest.TestCase):
    def test_react_runs_an_approved_call_and_reads_why_for_a_declined_one(self):
        import dspy

        ran: List[Any] = []

        def issue_refund(order_id: str, amount: int) -> str:
            """Refund an order."""
            ran.append(order_id)
            return "refunded"

        for answer, expected in ((None, "refunded"), (declined, "Over the limit")):
            tools = dsp.deliverd_tools([issue_refund], FakeDeliverd(answer))
            self.assertEqual(tools[0].args["amount"], {"type": "integer"})
            react = dspy.ReAct("request -> outcome", tools=tools, max_iters=2)
            calls = dspy.ToolCalls.from_dict_list([{"name": "issue_refund", "args": {"order_id": "1042", "amount": 5}}])
            results, _ = react._execute_tool_calls(calls)
            self.assertIn(expected, str(results.tool_call_results[0].value))
        self.assertEqual(ran, ["1042"])


@unittest.skipUnless(
    importlib.util.find_spec("browser_use") is not None and importlib.util.find_spec("pydantic_ai") is not None,
    "browser-use is not installed; the shapes were not checked here",
)
class RealBrowserUse(unittest.TestCase):
    def test_a_registered_action_keeps_its_schema_and_asks_first(self):
        from browser_use import Tools as RealTools
        from pydantic_ai import Agent
        from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
        from pydantic_ai.models.function import FunctionModel

        ran: List[Any] = []
        tools = RealTools()

        @tools.action("Submit the claim")
        @bu.deliverd_action(FakeDeliverd(declined))
        def submit_claim(claim_id: str, amount: float) -> str:
            ran.append(claim_id)
            return "submitted"

        self.assertEqual(list(tools.functions[0].function_schema.json_schema["properties"]), ["claim_id", "amount"])
        seen: List[Any] = []

        def model(messages: Any, info: Any) -> Any:
            last = messages[-1].parts[-1]
            if isinstance(last, ToolReturnPart):
                seen.append(last.content)
                return ModelResponse(parts=[TextPart("done")])
            return ModelResponse(parts=[ToolCallPart("submit_claim", {"claim_id": "1042", "amount": 5.0}, tool_call_id="a")])

        Agent(FunctionModel(model), tools=tools.functions).run_sync("go")
        self.assertEqual(ran, [])
        self.assertIn("Over the limit", seen[0])


@unittest.skipUnless(importlib.util.find_spec("livekit.agents") is not None if importlib.util.find_spec("livekit") else False, "livekit-agents is not installed; the shapes were not checked here")
class RealLiveKit(unittest.TestCase):
    def test_function_tool_builds_the_same_schema_and_a_refusal_is_a_tool_error(self):
        from livekit.agents import Agent, ToolError, function_tool
        from livekit.agents import RunContext as RealRunContext
        from livekit.agents.llm.utils import build_legacy_openai_schema, prepare_function_arguments

        ran: List[Any] = []

        class Support(Agent):
            def __init__(self) -> None:
                super().__init__(instructions="Help the caller.")

            @function_tool()
            @lk.deliverd_approval(FakeDeliverd(declined))
            async def issue_refund(self, context: RealRunContext, order_id: str, amount: float) -> str:
                """Refund an order."""
                ran.append(order_id)
                return "refunded"

        class Context(RealRunContext):
            def __init__(self) -> None:
                self._function_call = types.SimpleNamespace(call_id="call_7")
                self._session = object()
                self.updates: List[Any] = []

            async def update(self, message: Any, **kwargs: Any) -> None:
                self.updates.append(message)

        tool = Support().tools[0]
        schema = build_legacy_openai_schema(tool)["function"]["parameters"]["properties"]
        self.assertEqual(list(schema), ["order_id", "amount"])
        context = Context()
        args, kwargs = prepare_function_arguments(fnc=tool, json_arguments='{"order_id": "1042", "amount": 20}', call_ctx=context)
        with self.assertRaises(ToolError):
            run(tool(*args, **kwargs))
        self.assertEqual((ran, len(context.updates)), ([], 1))


if __name__ == "__main__":
    unittest.main()

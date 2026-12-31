"""smolagents: a person approves tool calls, or the agent's code, through Deliverd.

A smolagents ``CodeAgent`` writes its actions as Python and runs them, so one
step can call several tools. There are two places to put a person, and you can
use both.

**Around a tool.** Wrap the tools that matter and every call to them, from
code or from a ``ToolCallingAgent``, waits for a person first::

    from smolagents import CodeAgent, InferenceClientModel
    from deliverd import Deliverd
    from deliverd.adapters.smolagents import deliverd_tools

    deliverd = Deliverd()
    agent = CodeAgent(
        tools=deliverd_tools([issue_refund, lookup_order], deliverd, approvers=["finance"],
                             when=lambda tool, args: tool == "issue_refund"),
        model=InferenceClientModel(),
    )

An approved call runs as proposed. Anything else raises
:class:`ToolNotApproved` with why — the person's words, or the policy's — so the
rest of that code block does not run, and smolagents hands the model the error
as the step's observation. This runs where the tool runs, which is the local
executor; a remote executor (E2B, Docker, Modal, WebAssembly) ships tool source
into the sandbox, where there is no Deliverd client, so use the second place.

**Around the code.** :func:`approve_code_actions` puts the agent's executor
behind a person: each code block the model writes is shown to them, and runs
only on a yes. It works with every executor, sandboxed or not, because the
question is asked before the code is handed over::

    agent = CodeAgent(tools=[...], model=model, executor_type="e2b")
    approve_code_actions(agent, deliverd, approvers=["data-team"],
                         when=lambda code: "send_payment(" in code)

**A wait that runs out refuses the call**: smolagents cannot park a step and
come back to it, so a call nobody decided before ``timeout`` is not run and the
model is told it is still waiting. The request stays open in Deliverd. Leave
``timeout`` unset to wait as long as the request is open (``expires_in``, an
hour unless you say). **It fails closed**: an error asking is a refusal.

smolagents tool calls carry no id, so each wrapper keys its requests
``smolagents:<run>:<n>``, a fresh run per wrapper.

Shapes follow ``smolagents.Tool`` (``name``, ``description``, ``inputs``,
``output_type``, ``forward``, ``skip_forward_signature_validation``) and
``CodeAgent.python_executor`` (called with the code, returning ``CodeOutput``)
in ``smolagents`` 1.x. Nothing from smolagents is imported until a tool is
wrapped.
"""

from __future__ import annotations

from typing import Any, Callable, List, Mapping, Optional, Sequence

from ..duration import Duration
from ._shared import (
    Call,
    CallDescription,
    CallIds,
    Describe,
    Options,
    ToolNotApproved,
    When,
    check_call,
)

__all__ = ["ToolNotApproved", "approve_code_actions", "deliverd_tool", "deliverd_tools"]

PREFIX = "smolagents:"

#: What a code block is called in the request and in a refusal the model reads.
CODE_TOOL = "this code block"

_approved_tool_class: Optional[type] = None


def _input_of(inputs: Mapping[str, Any], args: Sequence[Any], kwargs: Mapping[str, Any]) -> Any:
    """What the model passed, by input name, however smolagents called the tool."""
    if not args:
        return dict(kwargs)
    if len(args) == 1 and not kwargs and isinstance(args[0], Mapping) and all(k in inputs for k in args[0]):
        return dict(args[0])
    named = dict(zip(list(inputs), args))
    named.update(kwargs)
    return named


def _tool_class() -> type:
    """A ``smolagents.Tool`` that asks first. Built once, when first needed, so
    importing this module does not need smolagents installed."""
    global _approved_tool_class
    if _approved_tool_class is not None:
        return _approved_tool_class
    from smolagents import Tool

    class DeliverdApprovedTool(Tool):  # type: ignore[misc, valid-type]
        """The wrapped tool, under its own name, description and inputs."""

        skip_forward_signature_validation = True

        def __init__(self, inner: Any, deliverd: Any, options: Options) -> None:
            self.name = inner.name
            self.description = inner.description
            self.inputs = inner.inputs
            self.output_type = inner.output_type
            if getattr(inner, "output_schema", None) is not None:
                self.output_schema = inner.output_schema
            self._inner = inner
            self._deliverd = deliverd
            self._options = options
            self._ids = CallIds(PREFIX)
            super().__init__()

        def setup(self) -> None:
            if not getattr(self._inner, "is_initialized", True):
                self._inner.setup()
            self.is_initialized = True

        def forward(self, *args: Any, **kwargs: Any) -> Any:
            call_id = self._ids.next()
            call = Call(call_id=call_id, tool=self.name, input=_input_of(self.inputs, args, kwargs), external_id=call_id)
            refused = check_call(call, self._deliverd, self._options)
            if refused is not None:
                raise refused
            return self._inner(*args, **kwargs)

    _approved_tool_class = DeliverdApprovedTool
    return DeliverdApprovedTool


def deliverd_tool(
    tool: Any,
    deliverd: Any,
    *,
    approvers: Optional[Sequence[str]] = None,
    when: Optional[When] = None,
    describe: Optional[Describe] = None,
    actions: Optional[Mapping[str, str]] = None,
    expires_in: Optional[Duration] = None,
    timeout: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> Any:
    """One smolagents tool that waits for a person before it runs.

    - ``when(tool, input)`` picks the calls that need a person; the rest run
      without asking. Every call when omitted. A plain function.
    - ``actions`` maps a tool name to a Deliverd action, whose gate decides
      instead: by policy, or by a person when a rule says so.
    - ``deliverd`` is a ``Deliverd``, or an ``AsyncDeliverd``, whose blocking
      client is used: smolagents calls tools synchronously.
    """
    options = Options(approvers, when, describe, actions, expires_in, timeout, flow_id, metadata)
    return _tool_class()(tool, deliverd, options)


def deliverd_tools(tools: Sequence[Any], deliverd: Any, **options: Any) -> List[Any]:
    """:func:`deliverd_tool` for each tool, with the same options. Use ``when``
    to name the few that need a person; the others are still wrapped, and run
    without asking."""
    return [deliverd_tool(tool, deliverd, **options) for tool in tools]


def _code_description(code: str) -> CallDescription:
    shown = code if len(code) <= 6000 else code[:5999] + "…"
    return CallDescription(
        title="Allow the agent to run this Python code",
        description="The agent wants to run:\n\n```python\n{}\n```".format(shown),
        risk="high",
    )


class _ApprovedExecutor:
    """The agent's executor, behind a person. Everything but running code goes
    straight to the executor it wraps."""

    def __init__(
        self,
        inner: Any,
        deliverd: Any,
        options: Options,
        when: Optional[Callable[[str], bool]],
    ) -> None:
        self._inner = inner
        self._deliverd = deliverd
        self._options = options
        self._when = when
        self._ids = CallIds(PREFIX + "code:")

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    def __call__(self, code_action: str) -> Any:
        if self._when is not None and not self._when(code_action):
            return self._inner(code_action)
        call_id = self._ids.next()
        call = Call(call_id=call_id, tool=CODE_TOOL, input={"code": code_action}, external_id=call_id)
        refused = check_call(call, self._deliverd, self._options)
        if refused is not None:
            raise refused
        return self._inner(code_action)


def approve_code_actions(
    agent: Any,
    deliverd: Any,
    *,
    approvers: Optional[Sequence[str]] = None,
    when: Optional[Callable[[str], bool]] = None,
    describe: Optional[Callable[[str], Any]] = None,
    action: Optional[str] = None,
    expires_in: Optional[Duration] = None,
    timeout: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> Any:
    """Have a person approve each code block a ``CodeAgent`` writes, before it runs.

    - ``when(code)`` picks the blocks that need a person; the rest run without
      asking. Every block when omitted, which includes the one that only calls
      ``final_answer`` — so name what matters.
    - ``describe(code)`` writes what the person reads; the code itself, in a
      code block, by default.
    - ``action`` sends each block to a Deliverd action's gate instead, with
      ``{"code": ...}`` as its input, so the organisation's rules decide.

    Returns the agent, whose ``python_executor`` now asks first.
    """
    executor = getattr(agent, "python_executor", None)
    if executor is None:
        raise TypeError("approve_code_actions() needs a CodeAgent: this agent has no python_executor.")
    if isinstance(executor, _ApprovedExecutor):
        return agent
    options = Options(
        approvers=approvers,
        describe=(lambda tool, input: describe(input["code"])) if describe else (lambda tool, input: _code_description(input["code"])),
        actions={CODE_TOOL: action} if action else None,
        expires_in=expires_in,
        timeout=timeout,
        flow_id=flow_id,
        metadata=metadata,
    )
    agent.python_executor = _ApprovedExecutor(executor, deliverd, options, when)
    return agent

"""DSPy: a person approves tool calls, through Deliverd.

DSPy writes and tunes the prompts; it does not decide who may let an agent
act. Wrap the tools of a ``dspy.ReAct`` (or any ``dspy.Tool``) and the calls
that matter wait for a person::

    import dspy
    from deliverd import Deliverd
    from deliverd.adapters.dspy import deliverd_tools

    agent = dspy.ReAct(
        "request -> outcome",
        tools=deliverd_tools([issue_refund, lookup_order], Deliverd(), approvers=["finance"],
                             when=lambda tool, args: tool == "issue_refund"),
    )
    agent(request="Refund order 1042")

An approved call runs as proposed and returns what the tool returns. Anything
else does not run, and the tool returns why instead — the person's words, the
policy's, or that nobody has decided yet — which ReAct puts in the trajectory
as the observation, so the model reads a reason it can act on rather than a
stack trace. Pass ``on_refusal="raise"`` to raise :class:`ToolNotApproved`
instead, for code that calls the tool itself.

The wrapped tool keeps its name, description and argument schema, so an
optimizer sees the same tool, and compiling a program asks nobody: only a call
asks. Each call is keyed ``dspy:<run>:<n>``, a fresh run per wrapper. **A wait
that runs out refuses the call**, and the request stays open in Deliverd.
**It fails closed**: an error asking is a refusal.

A tool whose function is ``async`` gets an async wrapper, for ``acall`` and
``aforward``; a plain one blocks while it waits, as DSPy calls it.

Shapes follow ``dspy.Tool`` (``func``, ``name``, ``desc``, ``args``,
``arg_types``, ``arg_desc``) in ``dspy`` 3.x. Nothing from DSPy is imported
until a tool is wrapped.
"""

from __future__ import annotations

import functools
import inspect
from typing import Any, Callable, List, Mapping, Optional, Sequence

from ..duration import Duration
from ._shared import Call, CallIds, Describe, Options, ToolNotApproved, When, check_call, check_call_async

__all__ = ["ToolNotApproved", "deliverd_tool", "deliverd_tools"]

PREFIX = "dspy:"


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
    on_refusal: str = "return",
) -> Any:
    """A ``dspy.Tool`` that waits for a person before it runs.

    ``tool`` is a ``dspy.Tool`` or a plain function, as ReAct takes either.

    - ``when(tool, input)`` picks the calls that need a person; the rest run
      without asking. Every call when omitted.
    - ``actions`` maps a tool name to a Deliverd action, whose gate decides
      instead: by policy, or by a person when a rule says so.
    - ``on_refusal``: ``"return"`` (the default) returns why as the tool's
      result; ``"raise"`` raises :class:`ToolNotApproved`.
    """
    import dspy

    if on_refusal not in ("return", "raise"):
        raise ValueError('on_refusal must be "return" or "raise".')
    inner = tool if isinstance(tool, dspy.Tool) else dspy.Tool(tool)
    options = Options(approvers, when, describe, actions, expires_in, timeout, flow_id, metadata)
    ids = CallIds(PREFIX)
    name = inner.name

    def refused_with(refusal: ToolNotApproved) -> Any:
        if on_refusal == "raise":
            raise refusal
        return refusal.reason

    def call_of(kwargs: Mapping[str, Any]) -> Call:
        call_id = ids.next()
        return Call(call_id=call_id, tool=name, input=dict(kwargs), external_id=call_id)

    func: Callable[..., Any] = inner.func
    if inspect.iscoroutinefunction(func):

        async def approved(**kwargs: Any) -> Any:
            refusal = await check_call_async(call_of(kwargs), deliverd, options)
            if refusal is not None:
                return refused_with(refusal)
            return await func(**kwargs)

    else:

        def approved(**kwargs: Any) -> Any:  # type: ignore[misc]
            refusal = check_call(call_of(kwargs), deliverd, options)
            if refusal is not None:
                return refused_with(refusal)
            return func(**kwargs)

    if inspect.isfunction(func) or inspect.ismethod(func):
        # The tool's own signature, so DSPy reads the same arguments from it.
        approved = functools.wraps(func)(approved)
    return dspy.Tool(
        approved,
        name=inner.name,
        desc=inner.desc,
        args=inner.args,
        arg_types=inner.arg_types,
        arg_desc=getattr(inner, "arg_desc", None),
    )


def deliverd_tools(tools: Sequence[Any], deliverd: Any, **options: Any) -> List[Any]:
    """:func:`deliverd_tool` for each tool, with the same options. Use ``when``
    to name the few that need a person; the others are still wrapped, and run
    without asking."""
    return [deliverd_tool(tool, deliverd, **options) for tool in tools]

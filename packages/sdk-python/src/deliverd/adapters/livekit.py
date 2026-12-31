"""LiveKit Agents: a person approves what a voice agent does, through Deliverd,
while the caller stays on the line.

A voice agent cannot leave a caller in silence while it waits. Put
:func:`deliverd_approval` under ``@function_tool()`` and a call to that tool
asks a person; meanwhile the tool reports progress with ``RunContext.update``,
which hands the conversation back to the model, so the agent tells the caller
it is being checked and keeps talking. When the person decides, the tool
finishes and the model hears the result::

    from livekit.agents import Agent, RunContext, function_tool
    from deliverd import AsyncDeliverd
    from deliverd.adapters.livekit import deliverd_approval

    deliverd = AsyncDeliverd()

    class Support(Agent):
        @function_tool()
        @deliverd_approval(deliverd, approvers=["supervisors"])
        async def issue_refund(self, context: RunContext, order_id: str, amount: float) -> str:
            \"\"\"Refund an order.\"\"\"
            ...

An approved call runs as proposed. Anything else raises ``ToolError`` with why —
the person's words, the policy's, or that nobody has decided yet — which
LiveKit hands the model as the tool's error, so the agent tells the caller the
real reason. Pass ``hold_message=None`` to wait without the update, holding the
turn instead, for a decision a policy makes in a moment.

Each call is keyed by LiveKit's call id (``livekit:<call_id>``), so a retried
call finds the request it already made. **A wait that runs out refuses the
call**: set ``timeout`` to how long a caller can be kept waiting, and the
request stays open in Deliverd. **It fails closed**: an error asking is a
refusal.

The tool must take the ``RunContext`` (any parameter typed ``RunContext``) for
the progress update; without one it holds the turn. The wrapper keeps the
function's name, signature and docstring, so ``function_tool`` builds the same
schema.

Shapes follow ``livekit.agents``: ``function_tool``, ``RunContext``
(``function_call.call_id``, ``update``) and ``ToolError``, in
``livekit-agents`` 1.x. LiveKit is imported only when a call is refused.
"""

from __future__ import annotations

import functools
import inspect
from typing import Any, Callable, Mapping, Optional, Sequence

from ..duration import Duration
from ._shared import (
    Call,
    CallIds,
    Describe,
    Options,
    When,
    arguments_of,
    check_call_async,
    field_of,
)

__all__ = ["DEFAULT_HOLD_MESSAGE", "deliverd_approval"]

PREFIX = "livekit:"

#: What the model is told while a person decides. It speaks to the caller from this.
DEFAULT_HOLD_MESSAGE = (
    "A person has been asked to approve this and has not answered yet. Tell the caller "
    "it is being checked and that you will tell them as soon as it is decided. Do not "
    "say it is done, and do not call this tool again for it."
)


def _is_run_context(value: Any) -> bool:
    """LiveKit's ``RunContext``, by shape: it carries the call and the session."""
    return hasattr(value, "function_call") and hasattr(value, "session")


def deliverd_approval(
    deliverd: Any,
    *,
    approvers: Optional[Sequence[str]] = None,
    when: Optional[When] = None,
    describe: Optional[Describe] = None,
    action: Optional[str] = None,
    hold_message: Optional[str] = DEFAULT_HOLD_MESSAGE,
    expires_in: Optional[Duration] = None,
    timeout: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """A decorator: the tool waits for a person before it runs. Put it under
    ``@function_tool()``.

    - ``when(tool, input)`` picks the calls that need a person; the rest run
      without asking. Every call when omitted.
    - ``action`` sends the call to a Deliverd action's gate instead, so the
      organisation's rules decide: by policy, or by a person they name.
    - ``hold_message`` is what the model is told while a person decides, as a
      ``RunContext.update``; ``None`` holds the turn instead.
    - ``deliverd`` is an ``AsyncDeliverd``, or a ``Deliverd`` asked on a worker
      thread, so the audio keeps flowing either way.
    """

    def decorate(fn: Callable[..., Any]) -> Callable[..., Any]:
        name = fn.__name__
        options = Options(
            approvers, when, describe, {name: action} if action else None, expires_in, timeout, flow_id, metadata
        )
        ids = CallIds(PREFIX)

        @functools.wraps(fn)
        async def approved(*args: Any, **kwargs: Any) -> Any:
            context = next((v for v in list(args) + list(kwargs.values()) if _is_run_context(v)), None)
            input = arguments_of(fn, args, kwargs, skip=lambda _name, value: _is_run_context(value))
            call_id = field_of(getattr(context, "function_call", None), "call_id")
            external_id = PREFIX + str(call_id) if call_id else ids.next()
            call = Call(call_id=external_id, tool=name, input=input, external_id=external_id)
            if context is not None and hold_message and (options.when is None or await _selected(options, name, input)):
                update = getattr(context, "update", None)
                if update is not None:
                    await update(hold_message)
            refusal = await check_call_async(call, deliverd, options)
            if refusal is not None:
                from livekit.agents import ToolError

                raise ToolError(refusal.reason)
            result = fn(*args, **kwargs)
            return await result if inspect.isawaitable(result) else result

        return approved

    return decorate


async def _selected(options: Options, tool: str, input: Any) -> bool:
    if options.actions and tool in options.actions:
        return True
    answer = options.when(tool, input) if options.when else True
    return bool(await answer) if inspect.isawaitable(answer) else bool(answer)

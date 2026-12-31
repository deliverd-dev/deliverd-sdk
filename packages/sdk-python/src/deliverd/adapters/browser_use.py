"""Browser Use: a person approves what a browser agent does that matters, through Deliverd.

A Browser Use 1.0 agent drives a real browser by writing Python against it, and
calls your custom actions — plain functions registered with
``@tools.action(...)`` — for anything outside the page. Two places to put a
person:

**Your actions.** Put :func:`deliverd_action` under ``@tools.action`` and every
call to that action waits for a person first::

    from browser_use import Agent, Tools
    from deliverd import Deliverd
    from deliverd.adapters.browser_use import deliverd_action

    deliverd = Deliverd()
    tools = Tools()

    @tools.action("Submit the claim form that is filled in on the page")
    @deliverd_action(deliverd, approvers=["claims"])
    async def submit_claim(claim_id: str, amount: float) -> str:
        ...

    await Agent("File claim 1042 on the portal", tools=tools).run()

An approved call runs as proposed. Anything else does not run, and the action
returns why instead — the person's words, the policy's, or that nobody has
decided yet — which is what the model reads as the action's result.

**Before a step it should not take alone.** Browser Use has no hook before the
Python it writes for each step, so a click on a page cannot be held by code.
:func:`add_ask_a_person` registers an ``ask_a_person`` action the agent calls
before an irreversible step — submit, pay, send, delete — and the instructions
to call it, for ``extend_system_message``::

    ask = add_ask_a_person(tools, deliverd, approvers=["claims"])
    Agent(task, tools=tools, extend_system_message=ask.instructions)

That one relies on the model asking, so keep the steps that must never happen
without a person behind an action of your own, or behind
``Browser(allowed_domains=...)``.

Each call is keyed ``browser-use:<run>:<n>``, a fresh run per action. **A wait
that runs out refuses the call**, and the request stays open in Deliverd.
**It fails closed**: an error asking is a refusal.

Shapes follow ``browser_use.Tools.action`` in ``browser-use`` 1.x, which hands
the function to Pydantic AI's ``Tool``: the wrapper keeps the function's name,
signature and docstring, so the model is shown the same action. Nothing from
Browser Use is imported here.
"""

from __future__ import annotations

import functools
import inspect
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional, Sequence

from ..duration import Duration
from ._shared import (
    Call,
    CallDescription,
    CallIds,
    Describe,
    Options,
    ToolNotApproved,
    When,
    arguments_of,
    check_call_async,
)

__all__ = ["AskAPerson", "ToolNotApproved", "add_ask_a_person", "deliverd_action"]

PREFIX = "browser-use:"


def deliverd_action(
    deliverd: Any,
    *,
    approvers: Optional[Sequence[str]] = None,
    when: Optional[When] = None,
    describe: Optional[Describe] = None,
    action: Optional[str] = None,
    expires_in: Optional[Duration] = None,
    timeout: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """A decorator: the action waits for a person before it runs. Put it under
    ``@tools.action(...)``.

    - ``when(action, input)`` picks the calls that need a person; the rest run
      without asking. Every call when omitted.
    - ``action`` sends the call to a Deliverd action's gate instead, so the
      organisation's rules decide: by policy, or by a person they name.
    - ``deliverd`` is a ``Deliverd`` (asked on a worker thread) or an
      ``AsyncDeliverd``. The wrapper is ``async`` either way, which Browser Use
      takes, so the browser keeps running while a person decides.
    """

    def decorate(fn: Callable[..., Any]) -> Callable[..., Any]:
        name = fn.__name__
        options = Options(
            approvers, when, describe, {name: action} if action else None, expires_in, timeout, flow_id, metadata
        )
        ids = CallIds(PREFIX)
        is_async = inspect.iscoroutinefunction(fn)

        @functools.wraps(fn)
        async def approved(*args: Any, **kwargs: Any) -> Any:
            call_id = ids.next()
            call = Call(call_id=call_id, tool=name, input=arguments_of(fn, args, kwargs), external_id=call_id)
            refusal = await check_call_async(call, deliverd, options)
            if refusal is not None:
                return refusal.reason
            result = fn(*args, **kwargs)
            return await result if is_async or inspect.isawaitable(result) else result

        return approved

    return decorate


@dataclass
class AskAPerson:
    """What :func:`add_ask_a_person` registered: the action's name, and the
    instructions that tell the agent when to call it."""

    name: str
    instructions: str


DEFAULT_INSTRUCTIONS = (
    "Before any step that cannot be undone — submitting a form, paying, sending a "
    "message, accepting terms, deleting or changing a record — call {name} with what "
    "you are about to do and the details a person needs to decide. Do the step only "
    "if the answer starts with APPROVED. If it does not, do not do the step: follow "
    "what the answer says, or finish and report that a person declined."
)


def add_ask_a_person(
    tools: Any,
    deliverd: Any,
    *,
    approvers: Optional[Sequence[str]] = None,
    name: str = "ask_a_person",
    expires_in: Optional[Duration] = None,
    timeout: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
    risk: str = "high",
) -> AskAPerson:
    """Register an action the agent calls to have a person approve its next
    step, and return the instructions for ``extend_system_message``.

    The action takes ``step`` (what it is about to do) and ``details`` (what a
    person needs to decide), and answers ``APPROVED`` — with the approver's note
    when they left one — or why not.
    """
    ids = CallIds(PREFIX + "ask:")
    options = Options(
        approvers=approvers,
        describe=lambda tool, input: CallDescription(
            title=str(input.get("step") or "Approve the browser agent's next step"),
            description=str(input.get("details") or "") or None,
            risk=risk,
        ),
        expires_in=expires_in,
        timeout=timeout,
        flow_id=flow_id,
        metadata=metadata,
    )

    async def ask_a_person(step: str, details: str = "") -> str:
        call_id = ids.next()
        # Named by the step, so a refusal reads "declined running the step …".
        label = 'the step "{}"'.format(step if len(step) <= 120 else step[:119] + "…")
        call = Call(call_id=call_id, tool=label, input={"step": step, "details": details}, external_id=call_id)
        refusal = await check_call_async(call, deliverd, options)
        if refusal is None:
            return "APPROVED: go ahead with: {}".format(step)
        return "NOT APPROVED. {}".format(refusal.reason)

    ask_a_person.__name__ = name
    ask_a_person.__qualname__ = name
    tools.action(
        "Ask a person to approve a step before you take it. Call this before anything "
        "that cannot be undone: submitting, paying, sending, accepting or deleting."
    )(ask_a_person)
    return AskAPerson(name=name, instructions=DEFAULT_INSTRUCTIONS.format(name=name))

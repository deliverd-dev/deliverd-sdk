"""Agno: a person confirms the tool calls an Agno agent pauses on, through
Deliverd.

Mark the tools that need a person the way Agno already asks —
``@tool(requires_confirmation=True)``, or a toolkit's
``requires_confirmation_tools`` — and a run comes back paused, with a
requirement for each call. Instead of answering them at a terminal::

    from agno.agent import Agent
    from deliverd import Deliverd
    from deliverd.adapters.agno import run_with_deliverd_approvals

    response = run_with_deliverd_approvals(
        agent, "Refund order 1042", Deliverd(), approvers=["finance"]
    )
    print(response.content)

Each call waiting for confirmation becomes one request in Deliverd, keyed by
the run and the call (``agno:<run_id>:<tool_call_id>``), so a retried round
finds the request it already made. An approved call is
``requirement.confirm()``. Anything else is ``requirement.reject()`` with the
reason in the call's ``confirmation_note`` — the person's words, or the
policy's — which Agno hands the model, so the agent reads why. The run then
goes on with ``agent.continue_run(run_response=...)`` until nothing is waiting.
``actions`` maps a tool to a registered Deliverd action, whose gate decides
instead: the organisation's rules, or a person they name.

This is the step Agno's own Super Agent guide describes as "propose a fix in
Slack, get our approval": the approval lands in Teams, Slack, email or the
app, and is on the organisation's audit trail.

**A wait that runs out leaves the call paused.** Agno keeps a paused run in
its database, so ``answer_requirements`` leaves an undecided call unanswered
and reports it in ``Resolution.pending``; ``run_with_deliverd_approvals``
returns the run still paused. Answering the same run again later finds the
same requests rather than filing new ones. **A failure to ask is not
permission**: an error asking about any call raises, and nothing is confirmed.
A call approved only with changes is rejected, and the model is told the
approved values, as in every other adapter here.

Shapes follow Agno 2.x and later: ``RunOutput.is_paused``,
``active_requirements`` (each with ``needs_confirmation``, ``tool_execution``
with ``tool_call_id``, ``tool_name``, ``tool_args`` and ``confirmation_note``,
``confirm()`` and ``reject()``), and ``Agent.continue_run`` /
``acontinue_run``. Older releases that list ``tools_requiring_confirmation``
and take ``tool.confirmed`` are read too. Nothing from Agno is imported here.
"""

from __future__ import annotations

import asyncio
from typing import Any, List, Mapping, Optional, Sequence

from ..duration import Duration
from ._shared import (
    Call,
    Describe,
    Options,
    Outcome,
    Resolution,
    When,
    decide,
    decide_async,
    field_of,
    fingerprint,
    max_rounds_error,
    parse_arguments,
)

__all__ = [
    "answer_requirements",
    "answer_requirements_async",
    "run_with_deliverd_approvals",
    "run_with_deliverd_approvals_async",
]

PREFIX = "agno:"


class _Waiting:
    """One call waiting for confirmation, in whichever shape this Agno has."""

    def __init__(self, requirement: Any, tool: Any) -> None:
        self.requirement = requirement
        self.tool = tool

    def confirm(self) -> None:
        if self.requirement is not None and callable(getattr(self.requirement, "confirm", None)):
            self.requirement.confirm()
        else:
            self.tool.confirmed = True

    def reject(self, reason: Optional[str]) -> None:
        if self.requirement is not None and callable(getattr(self.requirement, "reject", None)):
            self.requirement.reject()
        else:
            self.tool.confirmed = False
        if reason:
            try:
                self.tool.confirmation_note = reason
            except AttributeError:  # a frozen stand-in: the reason is still in Resolution.reasons
                pass


def _waiting(response: Any) -> List[_Waiting]:
    """The calls a paused run is waiting to have confirmed."""
    requirements = getattr(response, "active_requirements", None)
    if requirements is not None:
        out = []
        for requirement in requirements:
            if not getattr(requirement, "needs_confirmation", False):
                continue
            tool = getattr(requirement, "tool_execution", None) or getattr(requirement, "tool", None)
            if tool is not None:
                out.append(_Waiting(requirement, tool))
        return out
    return [_Waiting(None, tool) for tool in (getattr(response, "tools_requiring_confirmation", None) or [])]


def _call_of(response: Any, tool: Any) -> Call:
    name = str(field_of(tool, "tool_name") or field_of(tool, "name") or "a tool")
    args = parse_arguments(field_of(tool, "tool_args"))
    call_id = field_of(tool, "tool_call_id") or "{}:{}".format(name, fingerprint(args))
    run_id = getattr(response, "run_id", None) or "run"
    return Call(call_id=str(call_id), tool=name, input=args, external_id="{}{}:{}".format(PREFIX, run_id, call_id))


def _options(**kwargs: Any) -> Options:
    return Options(**kwargs)


def _apply(waiting: Sequence[_Waiting], calls: Sequence[Call], outcomes: Sequence[Outcome]) -> "Resolution[Any]":
    resolution: Resolution[Any] = Resolution()
    for item, call, outcome in zip(waiting, calls, outcomes):
        if outcome.pending:
            resolution.pending.append(call.call_id)
            continue
        if outcome.allowed:
            item.confirm()
        else:
            reason = outcome.reason or "A person did not approve running {}.".format(call.tool)
            item.reject(reason)
            resolution.reasons[call.call_id] = reason
        resolution.responses.append(item.requirement if item.requirement is not None else item.tool)
    return resolution


def answer_requirements(
    response: Any,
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
) -> "Resolution[Any]":
    """Ask about every call a paused run is waiting on, and answer each on the run.

    One round, for a loop you own: continue the run with
    ``agent.continue_run(run_response=response)`` when ``resolution.complete``.
    A call nobody decided before ``timeout`` is left unanswered, in
    ``resolution.pending``.
    """
    options = _options(
        approvers=approvers, when=when, describe=describe, actions=actions,
        expires_in=expires_in, timeout=timeout, flow_id=flow_id, metadata=metadata,
    )
    waiting = _waiting(response)
    calls = [_call_of(response, item.tool) for item in waiting]
    outcomes = [decide(call, deliverd, options) for call in calls]
    return _apply(waiting, calls, outcomes)


async def answer_requirements_async(
    response: Any,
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
) -> "Resolution[Any]":
    """``answer_requirements`` without blocking the event loop: the calls are asked about together."""
    options = _options(
        approvers=approvers, when=when, describe=describe, actions=actions,
        expires_in=expires_in, timeout=timeout, flow_id=flow_id, metadata=metadata,
    )
    waiting = _waiting(response)
    calls = [_call_of(response, item.tool) for item in waiting]
    outcomes: List[Outcome] = await asyncio.gather(*(decide_async(call, deliverd, options) for call in calls))
    return _apply(waiting, calls, outcomes)


def _paused(response: Any) -> bool:
    return bool(getattr(response, "is_paused", False)) and bool(_waiting(response))


def run_with_deliverd_approvals(
    agent: Any,
    input: Any,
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
    max_rounds: int = 10,
    **run_kwargs: Any,
) -> Any:
    """Run until nothing is waiting on a person, and return the last response.

    ``agent.run(input, **run_kwargs)`` first, then, after each round of
    decisions, ``agent.continue_run(run_response=response)``. Returns early,
    still paused, when ``timeout`` ran out before somebody decided. Works for
    an Agno ``Team`` too: it pauses and continues the same way.
    """
    response = agent.run(input, **run_kwargs)
    rounds = 0
    while _paused(response):
        if rounds >= max_rounds:
            raise max_rounds_error(max_rounds)
        rounds += 1
        resolution = answer_requirements(
            response, deliverd, approvers=approvers, when=when, describe=describe, actions=actions,
            expires_in=expires_in, timeout=timeout, flow_id=flow_id, metadata=metadata,
        )
        if not resolution.complete:
            return response
        response = agent.continue_run(run_response=response)
    return response


async def run_with_deliverd_approvals_async(
    agent: Any,
    input: Any,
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
    max_rounds: int = 10,
    **run_kwargs: Any,
) -> Any:
    """``run_with_deliverd_approvals`` with ``agent.arun`` and ``agent.acontinue_run``."""
    response = await agent.arun(input, **run_kwargs)
    rounds = 0
    while _paused(response):
        if rounds >= max_rounds:
            raise max_rounds_error(max_rounds)
        rounds += 1
        resolution = await answer_requirements_async(
            response, deliverd, approvers=approvers, when=when, describe=describe, actions=actions,
            expires_in=expires_in, timeout=timeout, flow_id=flow_id, metadata=metadata,
        )
        if not resolution.complete:
            return response
        response = await agent.acontinue_run(run_response=response)
    return response

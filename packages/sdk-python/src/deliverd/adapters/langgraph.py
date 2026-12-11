"""LangGraph and Deep Agents: a person decides through Deliverd, and the graph
waits without a process waiting on it.

Two ways in, for the two ways a LangGraph agent pauses.

**A node that asks.** Inside a node, instead of blocking on
``deliverd.approve()``::

    from langgraph.types import interrupt
    from deliverd.adapters.langgraph import approve_in_graph

    def refund(state, config):
        decision = approve_in_graph(
            deliverd,
            interrupt=interrupt,
            thread_id=config["configurable"]["thread_id"],
            step="refund",
            title="Refund £{} to {}".format(state["amount"], state["customer"]),
            approvers=["finance"],
            callback_url="https://agent.example.com/hooks/deliverd",
        )
        if not decision.approved:
            return {"refunded": False, "reason": decision.note}
        ...

and where the callback lands::

    from langgraph.types import Command
    from deliverd.adapters.langgraph import resume_from_callback

    envelope = deliverd.webhooks.construct_callback(secret, raw_body, signature)
    resume = resume_from_callback(envelope)
    if resume:
        graph.invoke(Command(resume=resume.value),
                     {"configurable": {"thread_id": resume.thread_id}})

The Python twin of ``approveInGraph`` in ``@deliverd/sdk/adapters``, with the
same guarantee. LangGraph re-runs a node from its first line when it resumes.
The request is keyed by ``langgraph:<thread>:<step>``, so the second run finds
the request the first one made, sees it settled and goes on without
interrupting again. A resume that arrives before anyone decided re-reads the
request, finds it still pending and returns ``approved=False,
status="pending"``. The decision is always Deliverd's record and never the
resume value, so a stray resume can never approve anything.

**Tool calls held by ``HumanInTheLoopMiddleware``.** Deep Agents, and any
``create_agent`` with that middleware, stop on the tools named in
``interrupt_on`` and return ``__interrupt__``. Hand those to
:func:`answer_interrupts` and resume with what it gives back::

    from deliverd.adapters.langgraph import answer_interrupts

    result = agent.invoke({"messages": [...]}, config)
    while result.get("__interrupt__"):
        answer = answer_interrupts(deliverd, result["__interrupt__"],
                                   thread_id=config["configurable"]["thread_id"],
                                   approvers=["finance"], timeout="10m")
        if not answer.complete:
            break  # still with a person: resume later with the same interrupts
        result = agent.invoke(Command(resume=answer.resume), config)

Each action request is one Deliverd request, keyed by thread, interrupt and
place (``deepagents:<thread>:<interrupt>:<n>``), so asking again about the
same interrupt finds the same requests. An approved call is ``approve``.
Anything else is ``reject`` with a message the model can act on: the person's
words, or the policy's. **A call approved only with changes is rejected**, and
the model is told the approved values, the same as every other adapter here.
The approver is not offered corrections. **A failure to ask is not
permission**: an error asking about any call raises, and nothing is resumed.

No dependency on LangGraph, LangChain or Deep Agents: ``interrupt`` is passed
in, interrupts are read by shape (``.value`` and ``.id``, or the same keys in
a dict), and the resume value is a plain dict. Shapes follow
``langgraph.types.Interrupt`` and LangChain's ``HumanInTheLoopMiddleware``
(``action_requests`` with ``name`` and ``args``; decisions of type
``approve`` or ``reject`` with ``message``) in ``langchain`` 1.x and
``deepagents`` 0.6.
"""

from __future__ import annotations

import functools
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Union

from ..duration import Duration, duration_seconds
from ._shared import (
    Call,
    Describe,
    Options,
    Outcome,
    When,
    call_async,
    decide,
    decide_async,
    field_of,
    fingerprint,
    parse_arguments,
)

__all__ = [
    "GraphDecision",
    "GraphResume",
    "InterruptAnswer",
    "approve_in_graph",
    "approve_in_graph_async",
    "resume_from_callback",
    "answer_interrupts",
    "answer_interrupts_async",
    "track_node",
]

#: Every node request's ``external_id`` starts with this; the thread and step
#: follow, and are what a callback is matched back to.
PREFIX = "langgraph:"
#: Every tool call held by ``HumanInTheLoopMiddleware``.
HITL_PREFIX = "deepagents:"

DEFAULT_NODE_EXPIRY: Duration = "24h"


@dataclass
class GraphDecision:
    """What the node goes on with."""

    approved: bool
    status: str
    note: Optional[str]
    decided_by: Optional[str]
    approval_id: str
    url: str
    #: What to run with when an ``input`` was sent and approved, with the
    #: approver's corrections. None otherwise.
    input: Optional[Dict[str, Any]]
    changes: List[Dict[str, Any]] = field(default_factory=list)


@dataclass
class GraphResume:
    """The thread to resume and the value to resume it with."""

    thread_id: str
    step: str
    value: Dict[str, Any]


@dataclass
class InterruptAnswer:
    """What one round of ``__interrupt__`` came to.

    ``resume`` is what to pass to ``Command(resume=...)``: the flat
    ``{"decisions": [...]}`` for one interrupt, or a dict keyed by interrupt id
    when several were pending at once. It is None until every call has an
    answer, because a partial list of decisions would be refused.
    """

    resume: Optional[Dict[str, Any]] = None
    #: The calls nobody decided before ``timeout``, as ``<interrupt>:<n>``.
    pending: List[str] = field(default_factory=list)
    #: Why each rejected call was rejected, by ``<interrupt>:<n>``.
    reasons: Dict[str, str] = field(default_factory=dict)

    @property
    def complete(self) -> bool:
        return not self.pending


# ── a node that asks ──────────────────────────────────────────────────────


def _expires_at(expires_in: Optional[Duration]) -> str:
    seconds = duration_seconds(expires_in if expires_in is not None else DEFAULT_NODE_EXPIRY)
    at = datetime.now(timezone.utc) + timedelta(seconds=seconds)
    return at.isoformat().replace("+00:00", "Z")


def _node_external_id(thread_id: str, step: str) -> str:
    if ":" in step:
        raise ValueError('step must not contain ":" (got "{}"): it is how the thread is found again.'.format(step))
    if not thread_id:
        raise ValueError("thread_id is required: it is how the graph is found again.")
    return "{}{}:{}".format(PREFIX, thread_id, step)


def _create_args(external_id: str, thread_id: str, step: str, kw: Mapping[str, Any]) -> Dict[str, Any]:
    metadata = dict(kw.get("metadata") or {})
    metadata["langgraph"] = {"thread_id": thread_id, "step": step}
    args: Dict[str, Any] = {
        "title": kw["title"],
        "description": kw.get("description"),
        "risk": kw.get("risk"),
        "factors": kw.get("factors"),
        "approvers": kw.get("approvers"),
        "external_id": external_id,
        "expires_at": _expires_at(kw.get("expires_in")),
        "callback_url": kw.get("callback_url"),
        "metadata": metadata,
        "flow_id": kw.get("flow_id"),
        "input": kw.get("input"),
        "editable_fields": kw.get("editable_fields"),
    }
    return {k: v for k, v in args.items() if v is not None}


def _graph_decision(approval: Any, sent_input: Optional[Dict[str, Any]]) -> GraphDecision:
    status = str(approval.status)
    approved = status == "approved"
    data = getattr(approval, "data", None)
    approved_input = getattr(data, "approved_input", None) if data is not None else None
    changes = list(getattr(data, "changes", None) or []) if data is not None else []
    return GraphDecision(
        approved=approved,
        status=status,
        note=approval.note,
        decided_by=approval.decided_by,
        approval_id=approval.id,
        url=approval.url,
        input=(approved_input or sent_input) if approved else None,
        changes=changes,
    )


def approve_in_graph(
    deliverd: Any,
    *,
    interrupt: Callable[[Dict[str, Any]], Any],
    thread_id: str,
    step: str,
    title: str,
    description: Optional[str] = None,
    risk: Optional[str] = None,
    factors: Optional[Sequence[Any]] = None,
    approvers: Optional[Sequence[str]] = None,
    callback_url: Optional[str] = None,
    expires_in: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    input: Optional[Dict[str, Any]] = None,
    editable_fields: Optional[Sequence[str]] = None,
    metadata: Optional[Mapping[str, Any]] = None,
    on_created: Optional[Callable[[Dict[str, Any]], Any]] = None,
) -> GraphDecision:
    """Ask once per thread and step; pause the graph until a person decides.

    ``interrupt`` is ``langgraph.types.interrupt``. ``on_created`` is called
    once, when the request is first made, with ``approval_id``, ``url`` and the
    ``callback_secret`` its callback is signed with.
    """
    external_id = _node_external_id(thread_id, step)
    approvals = deliverd.approvals
    approval = approvals.find_by_external_id(external_id)
    if approval is None:
        approval = approvals.create(**_create_args(external_id, thread_id, step, locals()))
        if on_created is not None:
            on_created({"approval_id": approval.id, "url": approval.url,
                        "callback_secret": getattr(approval, "callback_secret", None)})
    if approval.status == "pending":
        # Pauses the graph on the first run. It returns only when the graph is
        # resumed, and what it returns is not trusted: the request is re-read.
        interrupt({"deliverd": {"approval_id": approval.id, "url": approval.url}})
        approval = approvals.find_by_external_id(external_id) or approval
    return _graph_decision(approval, input)


async def approve_in_graph_async(
    deliverd: Any,
    *,
    interrupt: Callable[[Dict[str, Any]], Any],
    thread_id: str,
    step: str,
    title: str,
    description: Optional[str] = None,
    risk: Optional[str] = None,
    factors: Optional[Sequence[Any]] = None,
    approvers: Optional[Sequence[str]] = None,
    callback_url: Optional[str] = None,
    expires_in: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    input: Optional[Dict[str, Any]] = None,
    editable_fields: Optional[Sequence[str]] = None,
    metadata: Optional[Mapping[str, Any]] = None,
    on_created: Optional[Callable[[Dict[str, Any]], Any]] = None,
) -> GraphDecision:
    """:func:`approve_in_graph` for an async node, with ``Deliverd`` or ``AsyncDeliverd``."""
    external_id = _node_external_id(thread_id, step)
    approvals = deliverd.approvals
    approval = await call_async(approvals.find_by_external_id, external_id=external_id)
    if approval is None:
        approval = await call_async(approvals.create, **_create_args(external_id, thread_id, step, locals()))
        if on_created is not None:
            result = on_created({"approval_id": approval.id, "url": approval.url,
                                 "callback_secret": getattr(approval, "callback_secret", None)})
            if hasattr(result, "__await__"):
                await result
    if approval.status == "pending":
        interrupt({"deliverd": {"approval_id": approval.id, "url": approval.url}})
        approval = (await call_async(approvals.find_by_external_id, external_id=external_id)) or approval
    return _graph_decision(approval, input)


def resume_from_callback(envelope: Any) -> Optional[GraphResume]:
    """The thread to resume from a verified callback, or None.

    None for a callback that is not about a graph node's approval, and for a
    question: the graph stays paused until the request settles.
    """
    if field_of(envelope, "request_type") != "approval":
        return None
    event = str(field_of(envelope, "event") or "")
    if event == "approval.question":
        return None
    data = field_of(envelope, "data") or {}
    external_id = data.get("externalId") if isinstance(data, Mapping) else None
    if external_id is None and isinstance(data, Mapping):
        external_id = data.get("external_id")
    if not isinstance(external_id, str) or not external_id.startswith(PREFIX):
        return None
    rest = external_id[len(PREFIX):]
    cut = rest.rfind(":")
    if cut <= 0 or cut == len(rest) - 1:
        return None
    status = data.get("status") if isinstance(data, Mapping) else None
    return GraphResume(
        thread_id=rest[:cut],
        step=rest[cut + 1:],
        value={
            "approval_id": str(field_of(envelope, "request_id")),
            "status": str(status or (event.split(".", 1)[1] if "." in event else event)),
        },
    )


# ── tool calls held by HumanInTheLoopMiddleware ──────────────────────────


@dataclass
class _Held:
    interrupt_id: str
    index: int
    call: Call


def _held_calls(interrupts: Any, thread_id: str) -> List[_Held]:
    if not thread_id:
        raise ValueError("thread_id is required: it keeps each call's request apart from other threads'.")
    items = list(interrupts or [])
    held: List[_Held] = []
    for position, item in enumerate(items):
        value = field_of(item, "value")
        requests = field_of(value, "action_requests") if value is not None else None
        if not requests:
            raise ValueError(
                "Interrupt {} carries no action_requests: answer_interrupts only answers "
                "tool calls held by HumanInTheLoopMiddleware.".format(position)
            )
        interrupt_id = str(field_of(item, "id") or fingerprint(value))
        for index, request in enumerate(requests):
            tool = str(field_of(request, "name") or "a tool")
            args = parse_arguments(field_of(request, "args"))
            external_id = "{}{}:{}:{}".format(HITL_PREFIX, thread_id, interrupt_id, index)
            held.append(_Held(interrupt_id, index, Call(call_id="{}:{}".format(interrupt_id, index),
                                                        tool=tool, input=args, external_id=external_id)))
    return held


def _decision_of(outcome: Outcome, tool: str) -> Dict[str, Any]:
    if outcome.allowed:
        return {"type": "approve"}
    return {"type": "reject", "message": outcome.reason or "A person did not approve running {}.".format(tool)}


def _answer(held: List[_Held], outcomes: List[Outcome]) -> InterruptAnswer:
    answer = InterruptAnswer()
    by_interrupt: Dict[str, List[Dict[str, Any]]] = {}
    order: List[str] = []
    for h, outcome in zip(held, outcomes):
        if h.interrupt_id not in by_interrupt:
            by_interrupt[h.interrupt_id] = []
            order.append(h.interrupt_id)
        if outcome.pending:
            answer.pending.append(h.call.call_id)
            continue
        decision = _decision_of(outcome, h.call.tool)
        if decision["type"] == "reject":
            answer.reasons[h.call.call_id] = decision["message"]
        by_interrupt[h.interrupt_id].append(decision)
    if answer.pending:
        return answer
    if len(order) == 1:
        answer.resume = {"decisions": by_interrupt[order[0]]}
    else:
        answer.resume = {iid: {"decisions": by_interrupt[iid]} for iid in order}
    return answer


def _options(**kw: Any) -> Options:
    return Options(kw["approvers"], kw["when"], kw["describe"], kw["actions"], kw["expires_in"],
                   kw["timeout"], kw["flow_id"], kw["metadata"])


def answer_interrupts(
    deliverd: Any,
    interrupts: Any,
    *,
    thread_id: str,
    approvers: Optional[Sequence[str]] = None,
    when: Optional[When] = None,
    describe: Optional[Describe] = None,
    actions: Optional[Mapping[str, str]] = None,
    expires_in: Optional[Duration] = None,
    timeout: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> InterruptAnswer:
    """Ask about every held tool call and wait; return the resume value.

    ``when(tool, args)`` picks the calls that need a person; the rest are
    approved without asking (the middleware already chose to hold them, so
    leave it out unless you mean that). ``actions`` maps a tool to a Deliverd
    action whose gate decides instead. ``timeout`` bounds the wait; a call
    nobody decided in time is listed in ``pending`` and nothing is resumed.

    Raises on any error asking: a failure to ask is never read as permission.
    """
    options = _options(approvers=approvers, when=when, describe=describe, actions=actions,
                       expires_in=expires_in, timeout=timeout, flow_id=flow_id, metadata=metadata)
    held = _held_calls(interrupts, thread_id)
    deadline = time.monotonic() + duration_seconds(timeout) if timeout is not None else None
    outcomes: List[Outcome] = []
    for h in held:
        if deadline is not None:
            left = max(0.0, deadline - time.monotonic())
            # One budget for the round, not one per call: a call asked late
            # gets what the earlier ones left, and at least a second to answer.
            options.timeout = max(1.0, left)
        outcomes.append(decide(h.call, deliverd, options))
    return _answer(held, outcomes)


async def answer_interrupts_async(
    deliverd: Any,
    interrupts: Any,
    *,
    thread_id: str,
    approvers: Optional[Sequence[str]] = None,
    when: Optional[When] = None,
    describe: Optional[Describe] = None,
    actions: Optional[Mapping[str, str]] = None,
    expires_in: Optional[Duration] = None,
    timeout: Optional[Duration] = None,
    flow_id: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> InterruptAnswer:
    """:func:`answer_interrupts`, with the calls asked about together."""
    import asyncio

    options = _options(approvers=approvers, when=when, describe=describe, actions=actions,
                       expires_in=expires_in, timeout=timeout, flow_id=flow_id, metadata=metadata)
    held = _held_calls(interrupts, thread_id)
    outcomes = await asyncio.gather(*(decide_async(h.call, deliverd, options) for h in held))
    return _answer(held, list(outcomes))


# ── the run view ─────────────────────────────────────────────────────────────


def track_node(
    flow: Any,
    node: Callable[..., Any],
    *,
    title: Optional[str] = None,
    builder_step_id: Optional[str] = None,
    key: Optional[Union[str, Callable[[Any], str]]] = None,
    describe: Optional[Callable[[Any, Any], Mapping[str, Any]]] = None,
) -> Callable[..., Any]:
    """Wrap a node so each run of it is a step on the run view::

        graph.add_node("baseline", track_node(flow, baseline, builder_step_id="s2",
                       describe=lambda state, out: {"metric": (len(out["findings"]), "findings")}))

    Recorded as running when the node starts and done (or failed) when it
    returns, under the node's name. LangGraph runs a node again from its
    first line when it resumes, and the same key updates the same card, so a
    resumed node does not draw twice. In a loop, pass ``key`` as a function
    of the state to give each round its own card. ``describe`` turns the
    state and what the node returned into ``metric`` (a number, or a
    ``(number, label)`` pair), ``summary``, ``reads`` and ``writes``.
    """
    name = getattr(node, "__name__", "step")

    @functools.wraps(node)
    def wrapped(state: Any, *args: Any, **kwargs: Any) -> Any:
        step_key = key(state) if callable(key) else (key or name)
        with flow.track(step_key, title or name.replace("_", " ").capitalize(), skill=name, builder_step_id=builder_step_id) as step:
            out = node(state, *args, **kwargs)
            if describe is not None:
                about = dict(describe(state, out) or {})
                metric = about.get("metric")
                if isinstance(metric, tuple):
                    step.metric(metric[0], metric[1] if len(metric) > 1 else None)
                elif isinstance(metric, (int, float)):
                    step.metric(metric)
                step.summary = about.get("summary", step.summary)
                step.reads.extend(about.get("reads", []))
                step.writes.extend(about.get("writes", []))
            return out

    return wrapped

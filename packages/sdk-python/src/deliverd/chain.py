"""The agent chain: who an agent acts for, carried with its credentials.

Three calls, all for an agent signed in with OAuth (``dlvat_`` tokens):

- ``delegate(sub_agent_id)``: a token for a sub-agent this agent starts. It
  never holds more than this agent's token, and records that the sub-agent
  acts for this one (and for whoever this one acts for), so every gate the
  sub-agent asks is decided as strictly as every agent above it.
- ``act_for(person_token)``: this agent's token, naming the person it acts
  for. The person's credential is their own Deliverd OAuth token (``dlvo_``),
  or a start code they made on the agent's page (``dlvpg_``, good once, for
  minutes). They may not approve what the agent asks, and every token it
  delegates names them too.
- ``chain_token(audience)``: a signed, two-minute token saying who stands
  behind a call, for a service you call yourself. Send it in the
  ``Deliverd-Chain`` header; the service checks it against
  ``/.well-known/deliverd-jwks.json``.

Give a token from ``delegate`` or ``act_for`` to a client as its key:
``Deliverd(api_key=token.access_token)``. It is not renewed: ask again when it
runs out (``expires_in`` seconds).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Optional

from ._http import HttpClient
from .errors import DeliverdError
from .oauth import TOKEN_EXCHANGE_GRANT

ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token"


@dataclass(frozen=True)
class ChainedToken:
    access_token: str
    expires_in: int
    scope: str


@dataclass(frozen=True)
class ChainToken:
    chain_token: str
    expires_in: int
    header: str = "Deliverd-Chain"


class AgentChain:
    """Who this agent acts for: tokens for sub-agents, for a person, and chain tokens for calls onward."""

    def __init__(self, http: HttpClient) -> None:
        self._http = http

    def _own_token(self) -> str:
        token = self._http.bearer()
        if not token.startswith("dlvat_"):
            raise DeliverdError(
                0,
                "oauth_required",
                "This needs the agent's own OAuth token (dlvat_): sign the client in with OAuth "
                "(an agent client, or token exchange) rather than a key.",
            )
        return token

    def _exchange(self, form: Dict[str, str]) -> ChainedToken:
        url = "{}/api/oauth/token".format(self._http.base_url)
        status, body = self._http.post_form(
            url, {"grant_type": TOKEN_EXCHANGE_GRANT, "requested_token_type": ACCESS_TOKEN_TYPE, **form}
        )
        body = body if isinstance(body, dict) else {}
        token = body.get("access_token")
        if not (200 <= status < 300) or not token:
            error = body.get("error", "error")
            description = body.get("error_description")
            raise DeliverdError(
                status or 400,
                "oauth_token_refused",
                "The token endpoint refused: {}{}.".format(error, ": {}".format(description) if description else ""),
                {"oauth_error": error},
            )
        return ChainedToken(access_token=str(token), expires_in=int(body.get("expires_in") or 0), scope=str(body.get("scope") or ""))

    def delegate(self, sub_agent_id: str, scope: Optional[str] = None) -> ChainedToken:
        """A token for a sub-agent this agent starts, by the sub-agent's Deliverd id."""
        if not (sub_agent_id or "").strip():
            raise DeliverdError(0, "invalid_request", "Name the sub-agent by its Deliverd agent id.")
        form = {"subject_token": self._own_token(), "subject_token_type": ACCESS_TOKEN_TYPE, "audience": sub_agent_id.strip()}
        if scope:
            form["scope"] = scope
        return self._exchange(form)

    def act_for(self, person_token: str, scope: Optional[str] = None) -> ChainedToken:
        """This agent's token, naming the person it acts for: their Deliverd OAuth token (dlvo_) or a start code (dlvpg_)."""
        person = (person_token or "").strip()
        if not (person.startswith("dlvo_") or person.startswith("dlvpg_")):
            raise DeliverdError(
                0, "invalid_request", "Give the person's Deliverd OAuth token (dlvo_) or a start code they made for this agent (dlvpg_)."
            )
        form = {
            "subject_token": person,
            "subject_token_type": ACCESS_TOKEN_TYPE,
            "actor_token": self._own_token(),
            "actor_token_type": ACCESS_TOKEN_TYPE,
        }
        if scope:
            form["scope"] = scope
        return self._exchange(form)

    def chain_token(self, audience: str) -> ChainToken:
        """A signed chain token for a call to ``audience``: the origin or id of the service that will check it."""
        data: Any = self._http.request("POST", "/chain-tokens", body={"audience": audience})
        return ChainToken(chain_token=str(data["chainToken"]), expires_in=int(data.get("expiresIn") or 0), header=str(data.get("header") or "Deliverd-Chain"))

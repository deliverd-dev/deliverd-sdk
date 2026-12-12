"""The agent chain: delegate, act_for and chain_token send what the token endpoint and API expect."""

import json
import unittest
import urllib.parse

from deliverd import Deliverd, DeliverdError
from deliverd._http import Reply
from deliverd.oauth import AgentOAuth

AT = "urn:ietf:params:oauth:token-type:access_token"


def make(api_key=None):
    calls = []

    def transport(url, method, body, headers, timeout):
        calls.append((url, method, body, headers))
        if url.endswith("/api/oauth/token"):
            form = dict(urllib.parse.parse_qsl(body.decode()))
            if form.get("grant_type") == "client_credentials":
                return Reply(200, {}, json.dumps({"access_token": "dlvat_own", "expires_in": 900}))
            return Reply(200, {}, json.dumps({"access_token": "dlvat_chained", "expires_in": 600, "scope": "gates:write"}))
        return Reply(200, {}, json.dumps({"chainToken": "a.b.c", "expiresIn": 120, "header": "Deliverd-Chain"}))

    oauth = None if api_key else AgentOAuth(client_id="dlvac_x", client_secret="s")
    d = Deliverd(api_key=api_key, oauth=oauth, base_url="https://example.test", transport=transport)
    return d, calls


def exchanges(calls):
    out = []
    for url, _m, body, _h in calls:
        if url.endswith("/api/oauth/token"):
            form = dict(urllib.parse.parse_qsl(body.decode()))
            if form.get("grant_type") != "client_credentials":
                out.append(form)
    return out


class ChainTest(unittest.TestCase):
    def test_delegate_names_the_sub_agent_as_audience(self):
        d, calls = make()
        t = d.chain.delegate("sub-1", scope="gates:write")
        self.assertEqual((t.access_token, t.expires_in), ("dlvat_chained", 600))
        (form,) = exchanges(calls)
        self.assertEqual(form["subject_token"], "dlvat_own")
        self.assertEqual(form["subject_token_type"], AT)
        self.assertEqual(form["audience"], "sub-1")
        self.assertEqual(form["scope"], "gates:write")

    def test_act_for_sends_the_person_as_subject_and_the_agent_as_actor(self):
        d, calls = make()
        d.chain.act_for("dlvpg_code")
        (form,) = exchanges(calls)
        self.assertEqual(form["subject_token"], "dlvpg_code")
        self.assertEqual(form["actor_token"], "dlvat_own")
        self.assertEqual(form["actor_token_type"], AT)

    def test_act_for_refuses_other_credentials_before_calling(self):
        d, calls = make()
        with self.assertRaises(DeliverdError):
            d.chain.act_for("dlv_key")
        self.assertEqual(calls, [])

    def test_needs_an_oauth_token_not_a_key(self):
        d, _ = make(api_key="dlv_key")
        with self.assertRaises(DeliverdError) as e:
            d.chain.delegate("x")
        self.assertEqual(e.exception.code, "oauth_required")

    def test_chain_token(self):
        d, calls = make()
        t = d.chain.chain_token("https://claims.example")
        self.assertEqual((t.chain_token, t.header), ("a.b.c", "Deliverd-Chain"))
        _url, _m, body, _h = [c for c in calls if c[0].endswith("/chain-tokens")][0]
        self.assertEqual(json.loads(body), {"audience": "https://claims.example"})


if __name__ == "__main__":
    unittest.main()

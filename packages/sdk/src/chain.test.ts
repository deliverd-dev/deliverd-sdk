import { describe, expect, it } from "vitest";
import { Deliverd } from "./index.js";

function recorder(handler: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: URL | string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const { status, body } = handler(String(url), init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const AT = "urn:ietf:params:oauth:token-type:access_token";

describe("the agent chain", () => {
  function client() {
    let n = 0;
    const r = recorder((url, init) => {
      if (url.endsWith("/api/oauth/token")) {
        const form = new URLSearchParams(String(init.body));
        if (form.get("grant_type") === "client_credentials") return { status: 200, body: { access_token: "dlvat_own", expires_in: 900 } };
        return { status: 200, body: { access_token: `dlvat_chained_${++n}`, expires_in: 600, scope: "gates:write" } };
      }
      return { status: 200, body: { chainToken: "a.b.c", expiresIn: 120, header: "Deliverd-Chain" } };
    });
    const d = new Deliverd({ oauth: { clientId: "dlvac_x", clientSecret: "s" }, fetch: r.fetch, baseUrl: "https://example.test" });
    return { d, calls: r.calls };
  }
  const exchanges = (calls: { url: string; init: RequestInit }[]) =>
    calls.filter((c) => c.url.endsWith("/api/oauth/token")).map((c) => new URLSearchParams(String(c.init.body))).filter((f) => f.get("grant_type") !== "client_credentials");

  it("delegates its own token to a sub-agent, named as the audience", async () => {
    const { d, calls } = client();
    const t = await d.chain.delegate("11111111-2222-3333-4444-555555555555", { scope: "gates:write" });
    expect(t).toEqual({ accessToken: "dlvat_chained_1", expiresIn: 600, scope: "gates:write" });
    const [form] = exchanges(calls);
    expect(form!.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
    expect(form!.get("subject_token")).toBe("dlvat_own");
    expect(form!.get("subject_token_type")).toBe(AT);
    expect(form!.get("audience")).toBe("11111111-2222-3333-4444-555555555555");
    expect(form!.get("scope")).toBe("gates:write");
  });

  it("acts for a person: their token is the subject, the agent's own the actor", async () => {
    const { d, calls } = client();
    await d.chain.actFor("dlvpg_code");
    const [form] = exchanges(calls);
    expect(form!.get("subject_token")).toBe("dlvpg_code");
    expect(form!.get("actor_token")).toBe("dlvat_own");
    expect(form!.get("actor_token_type")).toBe(AT);
  });

  it("refuses anything but a person's token or start code before calling", async () => {
    const { d, calls } = client();
    await expect(d.chain.actFor("dlv_somekey")).rejects.toThrow(/dlvo_|dlvpg_/);
    expect(calls).toHaveLength(0);
  });

  it("needs the agent's own OAuth token, not a key", async () => {
    const { fetch } = recorder(() => ({ status: 200, body: {} }));
    const d = new Deliverd({ apiKey: "dlv_key", fetch, baseUrl: "https://example.test" });
    await expect(d.chain.delegate("x")).rejects.toMatchObject({ code: "oauth_required" });
  });

  it("asks the API for a chain token for an audience", async () => {
    const { d, calls } = client();
    const t = await d.chain.chainToken("https://claims.example");
    expect(t.chainToken).toBe("a.b.c");
    const api = calls.find((c) => c.url.endsWith("/api/v1/chain-tokens"))!;
    expect(JSON.parse(String(api.init.body))).toEqual({ audience: "https://claims.example" });
  });
});

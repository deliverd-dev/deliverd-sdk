import { DeliverdError } from "./errors.js";
import type { HttpClient } from "./http.js";
import { TOKEN_EXCHANGE_GRANT } from "./oauth.js";

/**
 * The agent chain: who an agent acts for, carried with its credentials.
 *
 * Three calls, all for an agent signed in with OAuth (`dlvat_` tokens):
 *
 * - `delegate(subAgentId)`: a token for a sub-agent this agent starts. It
 *   never holds more than this agent's token, and records that the sub-agent
 *   acts for this one (and for whoever this one acts for), so every gate the
 *   sub-agent asks is decided as strictly as every agent above it.
 * - `actFor(personToken)`: this agent's token, naming the person it acts
 *   for. The person's credential is their own Deliverd OAuth token, or a start
 *   code they made on the agent's page (good once, for minutes). They may not
 *   approve what the agent asks, and every token it delegates names them too.
 * - `chainToken(audience)`: a signed, two-minute token saying who stands
 *   behind a call, for a service you call yourself. Send it in the
 *   `Deliverd-Chain` header; the service checks it against
 *   `/.well-known/deliverd-jwks.json`.
 *
 * Give a token from `delegate` or `actFor` to a client as its key:
 * `new Deliverd({ apiKey: token })`. It is not renewed: ask again when it
 * runs out (`expiresIn` seconds).
 */

const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

export interface ChainedToken {
  accessToken: string;
  expiresIn: number;
  scope: string;
}

export class AgentChain {
  constructor(private readonly http: HttpClient) {}

  private async ownToken(): Promise<string> {
    const token = await this.http.bearer();
    if (!token.startsWith("dlvat_")) {
      throw new DeliverdError(
        0,
        "oauth_required",
        "This needs the agent's own OAuth token (dlvat_): sign the client in with OAuth (an agent client, or token exchange) rather than a key."
      );
    }
    return token;
  }

  private async exchange(form: Record<string, string>): Promise<ChainedToken> {
    const endpoint = `${this.http.baseUrl}/api/oauth/token`;
    const body = new URLSearchParams({ grant_type: TOKEN_EXCHANGE_GRANT, requested_token_type: ACCESS_TOKEN_TYPE, ...form });
    let response: Response;
    try {
      response = await this.http.fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: body.toString(),
      });
    } catch (cause) {
      throw new DeliverdError(0, "network_error", `Could not reach ${endpoint}.`, undefined, { cause });
    }
    const out = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };
    if (!response.ok || !out.access_token) {
      throw new DeliverdError(
        response.status || 400,
        "oauth_token_refused",
        `The token endpoint refused: ${out.error ?? "error"}${out.error_description ? `: ${out.error_description}` : ""}.`,
        { oauthError: out.error }
      );
    }
    return { accessToken: out.access_token, expiresIn: Number(out.expires_in ?? 0), scope: out.scope ?? "" };
  }

  /** A token for a sub-agent this agent starts, by the sub-agent's Deliverd id. */
  async delegate(subAgentId: string, options: { scope?: string } = {}): Promise<ChainedToken> {
    if (!subAgentId?.trim()) throw new DeliverdError(0, "invalid_request", "Name the sub-agent by its Deliverd agent id.");
    return this.exchange({
      subject_token: await this.ownToken(),
      subject_token_type: ACCESS_TOKEN_TYPE,
      audience: subAgentId.trim(),
      ...(options.scope ? { scope: options.scope } : {}),
    });
  }

  /** This agent's token, naming the person it acts for: their Deliverd OAuth token (dlvo_) or a start code they made (dlvpg_). */
  async actFor(personToken: string, options: { scope?: string } = {}): Promise<ChainedToken> {
    const person = personToken?.trim() ?? "";
    if (!person.startsWith("dlvo_") && !person.startsWith("dlvpg_")) {
      throw new DeliverdError(0, "invalid_request", "Give the person's Deliverd OAuth token (dlvo_) or a start code they made for this agent (dlvpg_).");
    }
    return this.exchange({
      subject_token: person,
      subject_token_type: ACCESS_TOKEN_TYPE,
      actor_token: await this.ownToken(),
      actor_token_type: ACCESS_TOKEN_TYPE,
      ...(options.scope ? { scope: options.scope } : {}),
    });
  }

  /** A signed chain token for a call to `audience`: the origin or id of the service that will check it. */
  async chainToken(audience: string): Promise<{ chainToken: string; expiresIn: number; header: "Deliverd-Chain" }> {
    return this.http.request<{ chainToken: string; expiresIn: number; header: "Deliverd-Chain" }>({
      method: "POST",
      path: "/chain-tokens",
      body: { audience },
    });
  }
}

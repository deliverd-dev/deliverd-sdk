import { askAboutCall, type ToolApprovalOptions, needsAsking } from "./shared.js";

/**
 * Genkit: a person approves an agent's tool calls, through Deliverd.
 *
 * In Genkit a tool pauses a turn by calling `ctx.interrupt(…)` (or the tool is
 * an interrupt from `ai.defineInterrupt`). The response then finishes
 * `"interrupted"` and lists what is waiting in `response.interrupts`. Mark the
 * tools that need a person that way, and let Deliverd answer them:
 *
 * ```ts
 * import { Deliverd } from "@deliverd/sdk";
 * import { generateWithDeliverdInterrupts } from "@deliverd/sdk/adapters";
 *
 * const issueRefund = ai.defineTool({ name: "issue_refund", … }, async (input, { interrupt, resumed }) => {
 *   if (!resumed?.toolApproved) interrupt({ reason: "needs finance" });
 *   return refund(input);
 * });
 *
 * const response = await generateWithDeliverdInterrupts(
 *   (resume, messages) => ai.generate({ tools: [issueRefund], messages, resume }),
 *   ai.generate({ prompt: "Refund order 1042", tools: [issueRefund] }),
 *   { deliverd: new Deliverd(), approvers: ["finance"] }
 * );
 * ```
 *
 * Each interrupt becomes a request in Deliverd. Approved, the tool is
 * restarted with `resumed: { toolApproved: true, … }`, so it runs, with the
 * approver's corrected values when they made any. Declined, the tool answers
 * with `{ error }`, the person's reason, and the model reads it instead of a
 * result. `resolveGenkitInterrupts` does one round, for a loop you own:
 * pass its `resume` to `ai.generate({ messages, resume })` or `chat.resume(…)`.
 *
 * An interrupt that `when` leaves out is not answered; it stays in the
 * response for your own code, the way an interrupt that asks the user a
 * question should.
 *
 * Shapes follow Genkit's interrupts guide and `@genkit-ai/ai`: an interrupt is
 * a tool request part `{ toolRequest: { name, ref, input }, metadata: { interrupt } }`;
 * `tool.restart(interrupt, resumed)` is that part with `metadata.resumed`;
 * `tool.respond(interrupt, output)` is `{ toolResponse: { name, ref, output }, metadata: { interruptResponse } }`.
 * They are built here by shape, so nothing from Genkit is imported.
 */

/** One interrupted tool request, as `response.interrupts` lists it. */
export interface GenkitInterrupt {
  toolRequest: { name: string; ref?: string; input?: unknown };
  metadata?: Record<string, unknown>;
}

/** The part of a Genkit `GenerateResponse` this adapter reads. */
export interface GenkitResponse {
  finishReason?: string;
  interrupts?: GenkitInterrupt[];
  /** The conversation so far, to send back with `resume`. */
  messages?: unknown[];
}

/** What to resume with: Genkit's `resume` option. */
export interface GenkitResume {
  restart: Array<GenkitInterrupt & { metadata: Record<string, unknown> }>;
  respond: Array<{ toolResponse: { name: string; ref?: string; output: unknown }; metadata: Record<string, unknown> }>;
}

/** The interrupts a response is waiting on, or none when it finished. */
export function pendingGenkitInterrupts(response: GenkitResponse): GenkitInterrupt[] {
  if (response.finishReason !== "interrupted") return [];
  return (response.interrupts ?? []).filter(
    (i): i is GenkitInterrupt => !!i && typeof i === "object" && !!i.toolRequest && typeof i.toolRequest.name === "string"
  );
}

/**
 * Ask Deliverd about each interrupt a response is waiting on and build the
 * `resume` that answers them. Returns null when no interrupt needed a person.
 */
export async function resolveGenkitInterrupts(
  response: GenkitResponse,
  options: ToolApprovalOptions & { runId?: string }
): Promise<GenkitResume | null> {
  const resume: GenkitResume = { restart: [], respond: [] };
  for (const [i, interrupt] of pendingGenkitInterrupts(response).entries()) {
    const { name, ref, input } = interrupt.toolRequest;
    if (!(await needsAsking(options, name, input ?? {}))) continue;
    const metadata = interrupt.metadata ?? {};
    const key = `genkit:${options.runId ?? "run"}:${ref ?? `${name}:${i}`}`;
    const outcome = await askAboutCall(name, input ?? {}, key, options);
    if (outcome.allowed) {
      const toolRequest = outcome.input ? { ...interrupt.toolRequest, input: outcome.input } : interrupt.toolRequest;
      resume.restart.push({
        toolRequest,
        metadata: {
          ...metadata,
          resumed: { toolApproved: true, approvedBy: outcome.decidedBy, note: outcome.note, changes: outcome.changes },
        },
      });
    } else {
      resume.respond.push({
        toolResponse: { name, ...(ref ? { ref } : {}), output: { error: outcome.reason } },
        metadata: { interruptResponse: true },
      });
    }
  }
  return resume.restart.length || resume.respond.length ? resume : null;
}

/**
 * Answer interrupts and resume until nothing is waiting on a person.
 *
 * `generate(resume, messages)` resumes the turn, for example
 * `(resume, messages) => ai.generate({ tools, messages, resume })`. `first` is
 * the first response, or the promise of it. A cap on rounds stops an agent
 * that keeps asking from waiting forever.
 */
export async function generateWithDeliverdInterrupts<Response extends GenkitResponse>(
  generate: (resume: GenkitResume, messages: unknown[] | undefined) => Promise<Response>,
  first: Response | Promise<Response>,
  options: ToolApprovalOptions & { runId?: string; maxRounds?: number }
): Promise<Response> {
  const maxRounds = options.maxRounds ?? 10;
  let response = await first;
  for (let round = 0; ; round++) {
    const resume = await resolveGenkitInterrupts(response, options);
    if (!resume) return response;
    if (round >= maxRounds) {
      throw new Error(`The run was still waiting for approval after ${maxRounds} rounds; stopping rather than asking forever.`);
    }
    response = await generate(resume, response.messages);
  }
}

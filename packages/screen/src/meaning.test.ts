import { describe, expect, it } from "vitest";
import { zeroShot } from "./adapters.js";
import { screen } from "./index.js";
import { applyMeaning, meaningOf, meaningRulesProblems, windows } from "./meaning.js";

const PLAN = "Project Kestrel launches in March at 20% below the market. Do not share outside the steering group.";
const NOTE = "The canteen opens at eight and closes at three on Fridays.";
// A stand-in for a model: knows what a plan reads like, not which words it uses.
const classify = (text: string, topics: readonly string[]) =>
  topics.map((topic) => ({ topic, score: topic === "unreleased product plans" && /launch/i.test(text) ? 0.93 : 0.04 }));

describe("screening by meaning", () => {
  it("holds text about a topic for a person, with no keyword of its own to find", async () => {
    const s = await screen(PLAN, { meaning: { classify, rules: [{ topic: "unreleased product plans", action: "ask" }] } });
    expect(s.verdict).toBe("ask");
    expect(s.allowed).toBe(false);
    expect(s.meaning).toEqual([{ topic: "unreleased product plans", score: 0.93, action: "ask" }]);
    expect(s.reasons[0]).toMatch(/reads as unreleased product plans \(93% sure\), so a person decides/);
  });

  it("lets other text through, and a note only says so", async () => {
    expect((await screen(NOTE, { meaning: { classify, rules: [{ topic: "unreleased product plans", action: "deny" }] } })).verdict).toBe("allow");
    const noted = await screen(PLAN, { meaning: { classify, rules: [{ topic: "unreleased product plans", action: "note" }] } });
    expect(noted.verdict).toBe("allow");
    expect(noted.reasons).toHaveLength(1);
  });

  it("never loosens what the patterns decided", () => {
    const denied = applyMeaning({ verdict: "deny" as const, reasons: ["A secret."] }, [{ topic: "x", score: 0.9, action: "ask" }]);
    expect(denied.verdict).toBe("deny");
  });

  it("reads long text in windows and keeps the highest score, under the rule's own bar", async () => {
    const long = `${"Routine text. ".repeat(400)}\n\nThe launch is in March.`;
    expect(windows(long).length).toBeGreaterThan(2);
    expect(await meaningOf(long, { classify, rules: [{ topic: "unreleased product plans", action: "ask" }] })).toHaveLength(1);
    expect(await meaningOf(long, { classify, rules: [{ topic: "unreleased product plans", action: "ask", minScore: 0.95 }] })).toHaveLength(0);
  });

  it("says what is wrong with rules", () => {
    expect(meaningRulesProblems([{ topic: "board minutes", action: "ask" }])).toEqual([]);
    expect(meaningRulesProblems([{ topic: "", action: "block", minScore: 2 }])).toHaveLength(3);
  });

  it("zeroShot asks the model every topic at once, multi-label", async () => {
    const seen: unknown[] = [];
    const c = zeroShot({ load: async () => async (text, labels, options) => (seen.push(options), { labels, scores: labels.map(() => 0.5) }) });
    expect(await c("text", ["a", "b"])).toEqual([{ topic: "a", score: 0.5 }, { topic: "b", score: 0.5 }]);
    expect(seen[0]).toMatchObject({ multi_label: true });
  });
});

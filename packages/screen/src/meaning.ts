/**
 * Screening by meaning (December 2026).
 *
 * Patterns find identifiers: an IBAN, a PPS number, a key. They cannot tell an
 * unreleased plan written in plain words from a harmless note, and that is the
 * gap a public post on a file analyzer described: data loss checks that match
 * keywords flag harmless files and miss the ones that matter.
 *
 * Here the organisation names topics it does not want sent ("unreleased
 * product plans", "board minutes", "pricing not yet announced") and what to do
 * when text is about one: hold it for a person (`ask`), refuse it (`deny`), or
 * only say so (`note`). A classifier you run scores the text against each
 * topic; the stricter of its answer and the patterns' answer wins.
 *
 * Like the detectors, the classifier is yours and runs where the text is:
 * `zeroShot()` in `./adapters` runs a small model on this machine with
 * transformers.js. Nothing here sends text anywhere. Pure, no imports.
 */

export const MEANING_ACTIONS = ["note", "ask", "deny"] as const;
export type MeaningAction = (typeof MEANING_ACTIONS)[number];

export interface MeaningRule {
  /** What the text is about, in plain words, such as "unreleased product plans". */
  topic: string;
  /** What to do when it is: say so, ask a person, or refuse. */
  action: MeaningAction;
  /** How sure the classifier must be, from 0 to 1. Default 0.8. */
  minScore?: number;
}

/** How strongly a text is about each topic, from 0 to 1. */
export type MeaningClassifier = (text: string, topics: readonly string[]) => Promise<readonly { topic: string; score: number }[]> | readonly { topic: string; score: number }[];

export interface MeaningMatch {
  topic: string;
  score: number;
  action: MeaningAction;
}

export interface MeaningOptions {
  classify: MeaningClassifier;
  rules: readonly MeaningRule[];
  /** Characters the classifier sees at once; longer text is read in windows and the highest score counts. Default 1500. */
  window?: number;
  /** At most this many windows are read. Default 24. */
  maxWindows?: number;
}

export const MEANING_RULES_MAX = 20;

export function meaningRulesProblems(rules: unknown): string[] {
  if (!Array.isArray(rules)) return ["Meaning rules are a list of { topic, action }."];
  const out: string[] = [];
  if (rules.length > MEANING_RULES_MAX) out.push(`At most ${MEANING_RULES_MAX} meaning rules.`);
  for (const [i, r] of rules.entries()) {
    const rule = r as Partial<MeaningRule> | null;
    if (!rule || typeof rule.topic !== "string" || !rule.topic.trim() || rule.topic.length > 200) out.push(`Rule ${i + 1} names a topic of up to 200 characters.`);
    if (!rule || !(MEANING_ACTIONS as readonly unknown[]).includes(rule.action)) out.push(`Rule ${i + 1}'s action is one of ${MEANING_ACTIONS.join(", ")}.`);
    if (rule?.minScore !== undefined && !(typeof rule.minScore === "number" && rule.minScore > 0 && rule.minScore <= 1)) out.push(`Rule ${i + 1}'s minScore is above 0 and at most 1.`);
  }
  return out;
}

/** The text in windows, cut at a paragraph or sentence where one is near. */
export function windows(text: string, size = 1500, max = 24): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest && out.length < max) {
    if (rest.length <= size) {
      out.push(rest);
      break;
    }
    const slice = rest.slice(0, size);
    const cut = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf(". "));
    const at = cut > size * 0.6 ? cut + 1 : size;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  return out;
}

/** Which rules the text meets: the highest score of any window, per topic. */
export async function meaningOf(text: string, options: MeaningOptions): Promise<MeaningMatch[]> {
  const rules = options.rules.filter((r) => r.topic.trim());
  if (!rules.length || !text.trim()) return [];
  const topics = rules.map((r) => r.topic.trim());
  const best = new Map<string, number>();
  for (const w of windows(text, options.window, options.maxWindows)) {
    for (const s of await options.classify(w, topics)) {
      if (typeof s.score === "number" && Number.isFinite(s.score)) best.set(s.topic, Math.max(best.get(s.topic) ?? 0, s.score));
    }
  }
  return rules
    .map((r) => ({ topic: r.topic.trim(), score: Math.round((best.get(r.topic.trim()) ?? 0) * 100) / 100, action: r.action, min: r.minScore ?? 0.8 }))
    .filter((m) => m.score >= m.min)
    .map(({ topic, score, action }) => ({ topic, score, action }));
}

type Verdict = "allow" | "redact" | "ask" | "deny";
const RANK: Record<Verdict, number> = { allow: 0, redact: 1, ask: 2, deny: 3 };

/** The stricter of the patterns' verdict and what the meaning rules say, with a reason for each rule met. */
export function applyMeaning<T extends { verdict: Verdict; reasons: string[] }>(assessment: T, matches: readonly MeaningMatch[]): T {
  if (!matches.length) return assessment;
  let verdict = assessment.verdict;
  const reasons = [...assessment.reasons];
  for (const m of matches) {
    const sure = `${Math.round(m.score * 100)}% sure`;
    if (m.action === "deny") {
      if (RANK.deny > RANK[verdict]) verdict = "deny";
      reasons.push(`It reads as ${m.topic} (${sure}), which your organisation does not send.`);
    } else if (m.action === "ask") {
      if (RANK.ask > RANK[verdict]) verdict = "ask";
      reasons.push(`It reads as ${m.topic} (${sure}), so a person decides.`);
    } else reasons.push(`It reads as ${m.topic} (${sure}).`);
  }
  return { ...assessment, verdict, reasons };
}

/**
 * Detectors to plug in beside the patterns, for what patterns cannot find:
 * people's names above all.
 *
 * Each adapter returns a `SpanDetector`, a function from the text to spans,
 * for `screen(text, { detectors })` here or `deliverd.screen(text, { detectors })`
 * in `@deliverd/sdk`. This package depends on none of them: you install the
 * model or run the service, and pass it in.
 *
 * Whatever runs the model should run where the text already is. A detector
 * that sends the text to a hosted service has sent it somewhere, which is the
 * thing this check exists to prevent.
 */

import { DATA_KINDS, type DataKind, type DetectedSpan, type SpanDetector } from "./data-screen.js";

/** One entity, as a token classifier returns it. Field names differ by library; any of these are read. */
export interface ClassifiedToken {
  entity?: string;
  entity_group?: string;
  label?: string;
  score?: number;
  start?: number | null;
  end?: number | null;
  word?: string;
}

/** A model's label, without its B-/I-/E-/S- position prefix, to a kind; null to ignore it. */
export type LabelMap = (label: string) => DataKind | null;

/**
 * What the common label sets mean. Person labels (`PER`, `PERSON`,
 * `private_person`, `NAME`, `GIVENNAME`, `SURNAME`) become names; email and
 * phone labels map to those kinds, which the patterns find too and the
 * overlap rules keep once. Anything else is ignored.
 */
export const defaultLabels: LabelMap = (label) => {
  const l = label.toLowerCase();
  if (/^(per|person|private_person|name|full_?name|first_?name|last_?name|given_?name|surname|username)$/.test(l)) return "person_name";
  if (/email/.test(l)) return "email";
  if (/phone|telephone/.test(l)) return "phone";
  if (/iban/.test(l)) return "iban";
  if (/credit_?card|card_?number/.test(l)) return "payment_card";
  if (/^ip(_?address)?$/.test(l)) return "ip_address";
  return null;
};

const stripPosition = (label: string) => label.replace(/^[BIESL]-/, "");

export interface TokenClassifierOptions {
  /** Ignore entities scored below this. Default 0.5. */
  minScore?: number;
  labels?: LabelMap;
}

/**
 * A Hugging Face token classifier as a detector: transformers.js in Node, or
 * anything with the same output, such as Perplexity's PII-Tracer or a GLiNER
 * model behind a small local server. Check the model's licence before you
 * ship it.
 *
 * ```ts
 * import { pipeline } from "@huggingface/transformers";
 * const ner = await pipeline("token-classification", "Xenova/bert-base-NER");
 * const names = tokenClassifier((text) => ner(text));
 * ```
 *
 * Offsets are used when the model gives them. When it gives only words, each
 * word is found in the text from where the last one ended. Adjacent tokens of
 * one kind become one span, so "Mary" and "Byrne" are one name.
 */
export function tokenClassifier(
  classify: (text: string) => readonly ClassifiedToken[] | Promise<readonly ClassifiedToken[]>,
  options: TokenClassifierOptions = {}
): SpanDetector {
  const minScore = options.minScore ?? 0.5;
  const labels = options.labels ?? defaultLabels;
  return async (text) => {
    const tokens = await classify(text);
    const spans: DetectedSpan[] = [];
    let cursor = 0;
    for (const t of tokens) {
      const raw = t.entity_group ?? t.entity ?? t.label;
      if (!raw || (t.score ?? 1) < minScore) continue;
      const kind = labels(stripPosition(raw));
      let start = typeof t.start === "number" ? t.start : -1;
      let end = typeof t.end === "number" ? t.end : -1;
      if (start < 0 || end <= start) {
        const word = (t.word ?? "").replace(/^##|^▁|^Ġ/, "").trim();
        if (!word) continue;
        start = text.indexOf(word, cursor);
        if (start < 0) continue;
        end = start + word.length;
      }
      cursor = end;
      if (!kind || !Object.hasOwn(DATA_KINDS, kind)) continue;
      const last = spans.at(-1);
      // "Mary" "Byrne", or a word split into sub-word pieces: one span.
      if (last && last.kind === kind && /^[\s-]?$/.test(text.slice(last.end, start))) last.end = end;
      else spans.push({ kind, start, end });
    }
    return spans;
  };
}

/** Presidio's entity types to kinds. */
const PRESIDIO: Record<string, DataKind> = {
  PERSON: "person_name",
  EMAIL_ADDRESS: "email",
  PHONE_NUMBER: "phone",
  IBAN_CODE: "iban",
  CREDIT_CARD: "payment_card",
  IP_ADDRESS: "ip_address",
  US_SSN: "us_ssn",
  UK_NINO: "uk_national_insurance",
  US_ITIN: "us_itin",
  US_PASSPORT: "passport",
  US_BANK_NUMBER: "bank_account",
  ES_NIF: "es_dni",
  ES_NIE: "es_dni",
  IT_FISCAL_CODE: "it_fiscal_code",
  PL_PESEL: "pl_pesel",
};

export interface PresidioOptions {
  /** The analyzer's address. Run it on your own machine or network. Default http://localhost:5002. */
  url?: string;
  language?: string;
  /** Default 0.5. */
  minScore?: number;
  /** Which Presidio entity types to ask for. Default the ones with a kind here. */
  entities?: readonly string[];
  fetch?: typeof globalThis.fetch;
}

/**
 * A Presidio analyzer as a detector, through its REST API (`POST /analyze`).
 * Run the analyzer yourself, next to the agent:
 * `docker run -p 5002:3000 mcr.microsoft.com/presidio-analyzer`.
 */
export function presidio(options: PresidioOptions = {}): SpanDetector {
  const url = (options.url ?? "http://localhost:5002").replace(/\/$/, "");
  const minScore = options.minScore ?? 0.5;
  const doFetch = options.fetch ?? globalThis.fetch;
  return async (text) => {
    const res = await doFetch(`${url}/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, language: options.language ?? "en", entities: options.entities ?? Object.keys(PRESIDIO) }),
    });
    if (!res.ok) throw new Error(`Presidio answered ${res.status}. Is the analyzer running at ${url}?`);
    const results = (await res.json()) as { entity_type: string; start: number; end: number; score: number }[];
    return results
      .filter((r) => r.score >= minScore && PRESIDIO[r.entity_type])
      .map((r) => ({ kind: PRESIDIO[r.entity_type]!, start: r.start, end: r.end }));
  };
}

/** The name model `names()` uses unless told otherwise: BERT fine-tuned for named entities, MIT licence, about 110 MB quantised. */
export const DEFAULT_NAME_MODEL = "Xenova/bert-base-NER";

export interface NamesOptions extends TokenClassifierOptions {
  /** A Hugging Face token-classification model that transformers.js can run. Default `DEFAULT_NAME_MODEL`. */
  model?: string;
  /** Told once, before the model is first loaded (and downloaded, the first time on this machine). */
  onLoad?: (model: string) => void;
  /** Loads the pipeline. Default transformers.js's `pipeline("token-classification", model)`; pass your own to load it another way. */
  load?: (model: string) => Promise<(text: string) => Promise<readonly ClassifiedToken[]>>;
}

type Pipeline = (text: string) => Promise<readonly ClassifiedToken[]>;

/**
 * People's names, found by a small model that runs on this machine. Opt in:
 * install transformers.js beside this package and add the detector.
 *
 * ```ts
 * // npm install @huggingface/transformers
 * import { screen } from "@deliverd/screen";
 * import { names } from "@deliverd/screen/adapters";
 *
 * const detectors = [names()];
 * const checked = await screen("Ask Mary Byrne about it", { detectors });
 * checked.text; // "Ask [NAME_1] about it"
 * ```
 *
 * The first call downloads the model from Hugging Face once and caches it;
 * after that nothing leaves the machine. Text is never sent anywhere: the
 * model runs in this process. It finds names as well as the model does,
 * which is well for English and worse for other languages and for names that
 * are also ordinary words. Organisations and places are ignored.
 */
export function names(options: NamesOptions = {}): SpanDetector {
  const model = options.model ?? DEFAULT_NAME_MODEL;
  let loading: Promise<Pipeline> | null = null;
  const load = async (): Promise<Pipeline> => {
    if (options.load) {
      options.onLoad?.(model);
      return options.load(model);
    }
    const specifier = "@huggingface/transformers";
    let mod: { pipeline: (task: string, model: string, options?: object) => Promise<Pipeline> };
    try {
      mod = (await import(specifier)) as typeof mod;
    } catch {
      throw new Error("names() runs a model with transformers.js. Install it beside @deliverd/screen: npm install @huggingface/transformers");
    }
    options.onLoad?.(model);
    return mod.pipeline("token-classification", model, { dtype: "q8" });
  };
  const detect = tokenClassifier(
    async (text) => {
      loading ??= load();
      return (await loading)(text);
    },
    options
  );
  return detect;
}

/* ── Meaning (December 2026) ──────────────────────────────────────────────── */

/** The model `zeroShot()` uses unless told otherwise: a small natural-language-inference model, about 90 MB quantised. Check its licence before you ship it. */
export const DEFAULT_MEANING_MODEL = "Xenova/nli-deberta-v3-xsmall";

type ZeroShotPipeline = (text: string, labels: string[], options?: object) => Promise<{ labels: string[]; scores: number[] }>;

export interface ZeroShotOptions {
  /** A Hugging Face zero-shot-classification model that transformers.js can run. Default `DEFAULT_MEANING_MODEL`. */
  model?: string;
  /** How a topic is put to the model. Default "This text is about {}." */
  hypothesis?: string;
  onLoad?: (model: string) => void;
  /** Loads the pipeline. Default transformers.js's `pipeline("zero-shot-classification", model)`. */
  load?: (model: string) => Promise<ZeroShotPipeline>;
}

/**
 * What a text is about, judged by a small model on this machine, for
 * `screen(text, { meaning: { classify: zeroShot(), rules } })`. Each topic is
 * scored on its own (multi-label), so a text can be about two things.
 *
 * ```ts
 * // npm install @huggingface/transformers
 * import { screen } from "@deliverd/screen";
 * import { zeroShot } from "@deliverd/screen/adapters";
 *
 * const meaning = { classify: zeroShot(), rules: [{ topic: "unreleased product plans", action: "ask" as const }] };
 * const checked = await screen(draft, { meaning });
 * ```
 *
 * The first call downloads the model once; after that nothing leaves the
 * machine. A model judging meaning is wrong some of the time: start with
 * `note`, look at what it flags, then move a rule to `ask`.
 */
export function zeroShot(options: ZeroShotOptions = {}): (text: string, topics: readonly string[]) => Promise<{ topic: string; score: number }[]> {
  const model = options.model ?? DEFAULT_MEANING_MODEL;
  let loading: Promise<ZeroShotPipeline> | null = null;
  const load = async (): Promise<ZeroShotPipeline> => {
    if (options.load) {
      options.onLoad?.(model);
      return options.load(model);
    }
    const specifier = "@huggingface/transformers";
    let mod: { pipeline: (task: string, model: string, options?: object) => Promise<ZeroShotPipeline> };
    try {
      mod = (await import(specifier)) as typeof mod;
    } catch {
      throw new Error("zeroShot() runs a model with transformers.js. Install it beside @deliverd/screen: npm install @huggingface/transformers");
    }
    options.onLoad?.(model);
    return mod.pipeline("zero-shot-classification", model, { dtype: "q8" });
  };
  return async (text, topics) => {
    if (!topics.length) return [];
    loading ??= load();
    const run = await loading;
    const out = await run(text, [...topics], { multi_label: true, hypothesis_template: options.hypothesis ?? "This text is about {}." });
    return out.labels.map((topic, i) => ({ topic, score: out.scores[i] ?? 0 }));
  };
}

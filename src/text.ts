/**
 * Lowercase, strip accents, and turn everything but letters and digits (in any
 * script) into single spaces. "+" and "#" survive so "C++" and "C#" stay distinct.
 */
export const normalize = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim();

/** Scripts written without spaces between words, where a quote can't be matched on word boundaries. */
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** True when `quote` appears in `source`, ignoring case, punctuation and spacing. */
export function quoteAppearsIn(quote: string, source: string): boolean {
  const q = normalize(quote);
  if (q.length < 3) return false;
  const s = normalize(source);
  if (UNSPACED_SCRIPT.test(q)) return s.includes(q);
  return ` ${s} `.includes(` ${q} `);
}

/** Strips the stray punctuation and quotes models sometimes wrap a title in (":Payment Webhook Processor"). */
export const cleanTitle = (title: string): string =>
  title.replace(/^[\s:;,.\-–—"'`*#]+|[\s:;,.\-–—"'`*#]+$/g, "").replace(/\s+/g, " ");

/** Strips the stray punctuation a model sometimes puts before a brief or a line (": We are building..."). */
export const cleanLead = (text: string): string => text.replace(/^[\s:;,.\-–—"'`*#]+/, "").trim();

/**
 * At most `max` words. A longer text is cut at its last clause break inside the
 * limit (when that keeps at least half of it) and ends with a full stop. Real
 * speakers sometimes write a single 100-word sentence, which a sentence limit lets through.
 */
export function limitWords(text: string, max: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= max) return text.trim();
  const head = words.slice(0, max).join(" ");
  const lastBreak = Math.max(...[",", ";", ":", " —", " –"].map((p) => head.lastIndexOf(p)));
  const cut = lastBreak >= head.length / 2 ? head.slice(0, lastBreak) : head;
  return `${cut.replace(/[\s,;:—–-]+$/, "")}.`;
}

/** Split only where punctuation is followed by a space and a new sentence, so "v2.1" stays whole. */
const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z0-9"'(\[])/;

const sentences = (text: string): string[] => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean ? clean.split(SENTENCE_BREAK) : [];
};

/** Keep at most `max` sentences. Models ignore length rules often enough that code enforces them. */
export const limitSentences = (text: string, max: number): string => sentences(text).slice(0, max).join(" ");

/** Drop every sentence that `isBad` flags. Used to scrub write-ups of anything still hidden. */
export const dropSentences = (text: string, isBad: (sentence: string) => boolean): string =>
  sentences(text)
    .filter((sentence) => !isBad(sentence))
    .join(" ");

/** "1 hint", "2 hints". */
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Pull the first JSON object out of a model reply that may wrap it in prose or code fences. */
export function extractJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf("{");
  if (start === -1) throw new Error("No JSON object in model output");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(candidate.slice(start, i + 1));
    }
  }
  throw new Error("Unterminated JSON object in model output");
}

/** Short and common words that say nothing about what a sentence proposes. */
const FILLER = new Set(
  "about after again also because been before being both could does doing done each even every from have here into just keep let lets like make many more most much need only other over really should some such than that their them then there these they thing think this those through want well were what when where which while will with would your".split(
    " ",
  ),
);

const contentWords = (text: string): Set<string> =>
  new Set(
    normalize(text)
      .split(" ")
      .filter((w) => w.length >= 4 && !FILLER.has(w)),
  );

/**
 * How much of the shorter text's vocabulary the other one repeats, from 0 to 1
 * (the overlap coefficient over content words). Catches a speaker restating an
 * earlier proposal in slightly different words.
 */
export function overlap(a: string, b: string): number {
  const [x, y] = [contentWords(a), contentWords(b)];
  const smaller = Math.min(x.size, y.size);
  return smaller < 3 ? 0 : [...x].filter((w) => y.has(w)).length / smaller;
}

/** At this overlap a proposal counts as a repeat of an earlier one. */
export const REPEAT_THRESHOLD = 0.6;


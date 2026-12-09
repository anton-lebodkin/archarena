/**
 * Lowercase, strip accents, and turn everything but letters and digits (in any
 * script) into single spaces. "+" and "#" survive so "C++" and "C#" stay distinct.
 */
export function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim();
}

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
export function cleanTitle(title: string): string {
  return title.replace(/^[\s:;,.\-–—"'`*#]+|[\s:;,.\-–—"'`*#]+$/g, "").replace(/\s+/g, " ");
}

/** Keep at most `max` sentences. Models ignore length rules often enough that code enforces them. */
export function limitSentences(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return clean;
  // Split only where punctuation is followed by a space and a new sentence, so "v2.1" stays whole.
  const sentences = clean.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(\[])/);
  return sentences.slice(0, max).join(" ");
}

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

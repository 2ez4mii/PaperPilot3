/**
 * Member 2: quote and number grounding.
 *
 * Mirrors the PaperPilot-Bench scorer (paperpilot-bench/scoring/normalize.py) so we
 * drop or repair a claim before the scorer would zero it:
 *   - quotes are compared after NFKC, curly-quote/dash folding, PDF de-hyphenation,
 *     whitespace collapsing and lower-casing;
 *   - numbers are digit strings plus the words "two".."twenty";
 *   - every number in a claim must appear in its quote;
 *   - quotes need at least 6 words and may not come from the title or front matter.
 *
 * EvidenceStore keeps every piece of paper text the agent actually received from the
 * corpus tools, so a quote can only be accepted if it is in text we really read.
 */

export const MIN_QUOTE_WORDS = 6;

const PUNCT: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '‛': "'",
  '“': '"', '”': '"', '„': '"', '‟': '"',
  '–': '-', '—': '-', '−': '-', '­': '',
};
const PUNCT_RE = /[‘’‚‛“”„‟–—−­]/g;
const DEHYPHEN_RE = /(\w)-[ \t]*\r?\n\s*(\w)/g;
const NUM_RE = /\d+(?:\.\d+)?/g;
const WORD_NUMBERS = [
  'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
];
const WORD_NUM_RE = new RegExp(`\\b(${WORD_NUMBERS.join('|')})\\b`, 'g');

/** Same steps as normalize() in the scorer. */
export function normalizeForMatch(text: string | null | undefined): string {
  if (!text) return '';
  let t = text.normalize('NFKC');
  t = t.replace(PUNCT_RE, (ch) => PUNCT[ch] ?? ch);
  t = t.replace(DEHYPHEN_RE, '$1$2');
  return t.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Numbers as digit strings, including the words two to twenty (scorer: numbers_in). */
export function numbersIn(text: string | null | undefined): string[] {
  const t = normalizeForMatch(text);
  const digits = t.match(NUM_RE) ?? [];
  const words = [...t.matchAll(WORD_NUM_RE)].map((m) => String(WORD_NUMBERS.indexOf(m[1]) + 2));
  return [...digits, ...words];
}

/** First number in a cell value, ignoring "±" and thousands commas (scorer: parse_number). */
export function parseNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let t = normalizeForMatch(String(value)).split('±')[0];
  t = t.replace(/(?<=\d),(?=\d{3})/g, '');
  const m = t.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

/** Like parseNumber, but returns the number as written ("88.0", not "88"). */
export function numberAsWritten(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  let t = normalizeForMatch(String(value)).split('±')[0];
  t = t.replace(/(?<=\d),(?=\d{3})/g, '');
  const m = t.match(/-?\d+(?:\.\d+)?/);
  return m ? m[0] : null;
}

/** Every number in `claim` also appears in `passage` (scorer: claim_numbers_backed). */
export function numbersBacked(claim: string, passage: string): boolean {
  const have = new Set(numbersIn(passage).map(Number));
  return numbersIn(claim).every((n) => have.has(Number(n)));
}

export function countWords(text: string): number {
  const t = normalizeForMatch(text);
  return t ? t.split(' ').length : 0;
}

function tokens(text: string): string[] {
  return normalizeForMatch(text).match(/[a-z0-9]+(?:\.[0-9]+)?/g) ?? [];
}

/** Cleans a raw corpus span into a quote: joins PDF line-wrap hyphens, collapses whitespace. */
function cleanSpan(raw: string): string {
  return raw.replace(DEHYPHEN_RE, '$1$2').replace(/\s+/g, ' ').trim();
}

function splitSentences(text: string): string[] {
  // Sentence ends, blank lines, and line breaks after a number/colon/full stop that start a
  // new capitalised line (table rows and captions sit on their own lines in PDF text).
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9(\[])|\n{2,}|(?<=[.!?:\d%)])[ \t]*\n(?=[A-Z])/)
    .map(cleanSpan)
    .filter(Boolean);
}

export interface GroundOptions {
  /** Numbers (as strings) that the chosen quote must contain, e.g. the claim's numbers. */
  requiredNumbers?: string[];
  /** Share of the quote's tokens a corpus sentence must cover to replace a non-verbatim quote. */
  minCoverage?: number;
}

export type GroundResult =
  | { ok: true; quote: string; snapped: boolean }
  | { ok: false; reason: 'unknown_paper' | 'no_text_read' | 'from_title' | 'not_found' | 'too_short' };

interface PaperText {
  raw: string;
  norm: string;
}

export class EvidenceStore {
  /** Every paper ID the tools have confirmed exists in the corpus. */
  readonly knownIds = new Set<string>();
  private readonly titles = new Map<string, string>();
  private readonly texts = new Map<string, PaperText[]>();

  addKnownId(paperId: string): void {
    if (paperId) this.knownIds.add(paperId);
  }

  addTitle(paperId: string, title: string): void {
    this.addKnownId(paperId);
    if (title) this.titles.set(paperId, title);
  }

  /** Adds body text (abstract, a section, or a search snippet) the agent received for a paper. */
  addText(paperId: string, text: string): void {
    if (!paperId || !text || !text.trim()) return;
    this.addKnownId(paperId);
    const list = this.texts.get(paperId) ?? [];
    const norm = normalizeForMatch(text);
    // Keep near-duplicates: a search snippet and read() can hold the same words, but only
    // read() keeps the line breaks that separate table rows from sentences.
    if (!list.some((t) => t.raw === text)) list.push({ raw: text, norm });
    this.texts.set(paperId, list);
  }

  hasText(paperId: string): boolean {
    return (this.texts.get(paperId)?.length ?? 0) > 0;
  }

  /**
   * Returns a quote the scorer will accept for `paperId`, or why there is none.
   * An exact (normalized) match keeps the agent's quote. Otherwise the corpus sentence
   * that covers most of the quote's words replaces it, if coverage is high enough.
   */
  ground(paperId: string, quote: string, opts: GroundOptions = {}): GroundResult {
    if (!this.knownIds.has(paperId)) return { ok: false, reason: 'unknown_paper' };
    const chunks = this.texts.get(paperId);
    if (!chunks || chunks.length === 0) return { ok: false, reason: 'no_text_read' };

    const required = (opts.requiredNumbers ?? []).map(Number);
    const hasRequired = (s: string) => {
      const have = new Set(numbersIn(s).map(Number));
      return required.every((n) => have.has(n));
    };
    const title = normalizeForMatch(this.titles.get(paperId));
    const q = normalizeForMatch(quote);

    if (q && title && title.includes(q)) return { ok: false, reason: 'from_title' };

    if (q && countWords(q) >= MIN_QUOTE_WORDS && chunks.some((c) => c.norm.includes(q)) && hasRequired(q)) {
      return { ok: true, quote: cleanSpan(quote), snapped: false };
    }

    // Snap to a corpus sentence. Candidates must cover most of the quote's words (recall);
    // among them pick the best F1, so a sentence that also carries a table row or the next
    // sentence (search snippets join lines with spaces) loses to the clean sentence.
    const qTokens = tokens(quote);
    if (qTokens.length === 0) return { ok: false, reason: 'not_found' };
    const qSet = new Set(qTokens);
    const qNumbers = numbersIn(quote).map(Number);
    const minCoverage = opts.minCoverage ?? 0.8;
    let best: { sentence: string; f1: number } | null = null;
    for (const chunk of chunks) {
      for (const sentence of splitSentences(chunk.raw)) {
        if (countWords(sentence) < MIN_QUOTE_WORDS) continue;
        const sTokens = new Set(tokens(sentence));
        let hit = 0;
        for (const tok of qSet) if (sTokens.has(tok)) hit += 1;
        const recall = hit / qSet.size;
        if (recall < minCoverage) continue;
        const precision = hit / sTokens.size;
        const f1 = (2 * precision * recall) / (precision + recall);
        if (best && (f1 < best.f1 || (f1 === best.f1 && sentence.length >= best.sentence.length))) continue;
        const sNums = new Set(numbersIn(sentence).map(Number));
        if (qNumbers.every((n) => sNums.has(n)) && hasRequired(sentence)) best = { sentence, f1 };
      }
    }
    if (best) {
      if (title && title.includes(normalizeForMatch(best.sentence))) return { ok: false, reason: 'from_title' };
      return { ok: true, quote: best.sentence, snapped: true };
    }
    return { ok: false, reason: countWords(q) < MIN_QUOTE_WORDS ? 'too_short' : 'not_found' };
  }
}

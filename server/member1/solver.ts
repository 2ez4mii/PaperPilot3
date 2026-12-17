/**
 * Member 1: closed-corpus solvers for `find_papers` and `citation_links`.
 *
 * Connects to PaperPilot-Bench via `mountBenchRoutes(app, { member1: solveMember1Task })`:
 * - Uses only the closed-corpus tools (`search`, `get_metadata`, `list_sections`, `read`)
 *   against `{tools_url}` — zero external APIs (no OpenAlex).
 * - Enforces the per-query tool-call budget (`maxToolCalls`, default 15).
 * - `find_papers`: runs multi-phrasing search, hydrates top abstracts via `get_metadata`,
 *   ranks by combined retrieval + lexical relevance, abstains cleanly on off-topic traps,
 *   and returns `{ ranked_ids }` (at most 10 corpus IDs).
 * - `citation_links`: reads each paper's References (via full-paper `read` when available,
 *   falling back to `list_sections` + `read`) and matches references against candidate
 *   papers' arXiv IDs and normalized titles/authors, returning `{ edges }`.
 */

import type { CitationEdge, PaperMetadata } from '../../src/types/paperpilot';
import { extractInCorpusCitationEdges } from '../../src/utils/paperpilotUtils';
import { parseJsonObject } from '../member2/agentLoop';
import { normalizeForMatch } from '../member2/grounding';
import type { AgentModel } from '../member2/model';
import type { BenchTask, SolveResult } from '../member2/solvers';
import { MEMBER1_TASK_TYPES } from '../member2/devAgentServer';

export interface Member1SolverOptions {
  maxToolCalls: number | null;
  model?: AgentModel;
  fetchImpl?: FetchLike;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

interface RawSearchHit {
  paper_id: string;
  title: string;
  section: string;
  snippet: string;
  score: number;
}

const MAX_FIND_PAPERS = 10;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'as', 'into', 'about', 'between', 'through', 'during', 'before', 'after',
  'above', 'below', 'under', 'over', 'again', 'further', 'then', 'once', 'here', 'there',
  'when', 'where', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most',
  'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than', 'too',
  'very', 'can', 'will', 'just', 'should', 'now', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'that', 'this', 'these', 'those',
  'which', 'what', 'who', 'whom', 'whose', 'their', 'its', 'our', 'we', 'they', 'it',
  'paper', 'papers', 'study', 'studies', 'work', 'works', 'research', 'article', 'articles',
  'find', 'list', 'identify', 'retrieve', 'search', 'relevant', 'related', 'recent',
  'method', 'methods', 'approach', 'approaches', 'technique', 'techniques', 'model', 'models',
  'system', 'systems', 'framework', 'frameworks', 'using', 'used', 'use', 'based', 'via',
  'towards', 'toward', 'evaluating', 'evaluation', 'benchmark', 'benchmarks', 'analysis',
  'survey', 'review', 'propose', 'proposed', 'new', 'novel', 'improve', 'improved', 'improving',
]);

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v).trim();
}

function stripArxivVersion(id: string): string {
  return id.replace(/v\d+$/i, '');
}

function tokenizeContent(text: string): string[] {
  const norm = normalizeForMatch(text)
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return [];

  const tokens: string[] = [];
  for (const raw of norm.split(' ')) {
    const parts = raw.includes('-') ? [raw.replace(/-/g, ''), ...raw.split('-')] : [raw];
    for (const part of parts) {
      if (part.length < 2) continue;
      if (STOP_WORDS.has(part)) continue;
      tokens.push(part);
    }
  }
  return tokens;
}

function stemToken(token: string): string {
  if (token.length <= 4) return token;
  return token
    .replace(/(?:ing|ed|es|ies|s)$/i, (m) => (m.toLowerCase() === 'ies' ? 'y' : ''))
    .toLowerCase();
}

function uniqueContentTerms(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of tokenizeContent(text)) {
    const stemmed = stemToken(tok);
    if (stemmed.length < 2 || seen.has(stemmed)) continue;
    seen.add(stemmed);
    out.push(stemmed);
  }
  return out;
}

function extractBigrams(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    out.push(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return out;
}

function buildSearchQueries(rawQuery: string): string[] {
  const clean = rawQuery.replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const queries: string[] = [clean];
  const seen = new Set<string>([clean.toLowerCase()]);

  // 2nd phrasing: strip conversational framing and keep focused content terms
  const contentWords = tokenizeContent(clean);
  if (contentWords.length >= 2) {
    const focused = Array.from(new Set(contentWords)).join(' ');
    if (focused && !seen.has(focused.toLowerCase())) {
      seen.add(focused.toLowerCase());
      queries.push(focused);
    }
  }

  // 3rd phrasing (only for long queries): top 5 most distinctive (longest) content words
  if (contentWords.length >= 6) {
    const distinctive = Array.from(new Set(contentWords))
      .sort((a, b) => b.length - a.length)
      .slice(0, 5)
      .join(' ');
    if (distinctive && !seen.has(distinctive.toLowerCase())) {
      seen.add(distinctive.toLowerCase());
      queries.push(distinctive);
    }
  }

  return queries.slice(0, 3);
}

const QUERY_EXPANSION_SCHEMA = {
  type: 'object',
  properties: {
    queries: {
      type: 'array',
      items: { type: 'string' },
      description: '3 concise plain-keyword BM25 search queries (2-5 words each, no quotes or boolean operators).',
    },
  },
  required: ['queries'],
};

const RERANK_SCHEMA = {
  type: 'object',
  properties: {
    abstain: {
      type: 'boolean',
      description: 'true ONLY if none of the candidate papers genuinely address the requested topic or criteria.',
    },
    reason: {
      type: 'string',
      description: 'One concise sentence explaining why you abstained, or summarizing selection.',
    },
    ranked_ids: {
      type: 'array',
      items: { type: 'string' },
      description: 'Relevant paper_ids ordered from most central/directly relevant to least relevant.',
    },
  },
  required: ['abstain', 'reason', 'ranked_ids'],
};

async function expandSearchQueriesWithModel(
  rawQuery: string,
  model: AgentModel,
  maxTotalQueries: number,
): Promise<{ queries: string[]; inputTokens: number; outputTokens: number }> {
  const baseQueries = buildSearchQueries(rawQuery);
  const seen = new Set<string>(baseQueries.map((q) => q.toLowerCase()));
  const merged = [...baseQueries];

  try {
    const turn = await model.generate({
      system:
        'You generate crisp BM25 keyword search queries over a closed library of academic papers. Output JSON only.',
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: [
                `Research topic / request: ${rawQuery}`,
                'Generate 3 diverse plain-keyword search queries (2 to 5 words each) to maximize recall in a BM25 index.',
                'Use canonical technical terms, synonyms, acronyms, or benchmark names. No quotes, no OR/AND operators, no punctuation.',
              ].join('\n'),
            },
          ],
        },
      ],
      jsonSchema: QUERY_EXPANSION_SCHEMA,
    });

    const parsed = parseJsonObject(turn.text);
    const expanded = Array.isArray(parsed?.queries) ? (parsed!.queries as unknown[]) : [];
    for (const item of expanded) {
      const cleaned = str(item)
        .replace(/["'()]/g, ' ')
        .replace(/\b(AND|OR|NOT)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned.length < 3) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(cleaned);
    }

    return {
      queries: merged.slice(0, maxTotalQueries),
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
    };
  } catch {
    return {
      queries: merged.slice(0, maxTotalQueries),
      inputTokens: 0,
      outputTokens: 0,
    };
  }
}

interface CandidateRecord {
  paper_id: string;
  title: string;
  year: number;
  authors: string[];
  abstract: string;
  snippets: string[];
  rrfScore: number;
  maxRawScore: number;
  hitCount: number;
  queryCount: number;
}

async function rerankCandidatesWithModel(
  rawQuery: string,
  candidates: CandidateRecord[],
  maxResults: number,
  model: AgentModel,
): Promise<{
  ok: boolean;
  abstain: boolean;
  reason: string;
  rankedIds: string[];
  inputTokens: number;
  outputTokens: number;
}> {
  const candidateBlocks = candidates.slice(0, 18).map((c, idx) => {
    const bodyText = c.abstract
      ? `Abstract: ${c.abstract.slice(0, 900)}`
      : `Matching passages: ${c.snippets.slice(0, 2).join(' | ').slice(0, 700)}`;
    return [
      `[${idx + 1}] paper_id=${c.paper_id}${c.year ? ` (${c.year})` : ''}`,
      `Title: ${c.title || '(unknown title)'}`,
      bodyText,
    ].join('\n');
  });

  try {
    const turn = await model.generate({
      system: [
        'You are PaperPilot, a strict academic literature relevance judge and reranker over a closed library.',
        'Evaluate candidate papers strictly from their provided titles, years, abstracts, and passages.',
        'Never invent paper IDs. Only select IDs from the candidate list.',
      ].join('\n'),
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: [
                `RESEARCH TOPIC / FIND-PAPERS REQUEST:\n${rawQuery}`,
                `Return at most ${maxResults} paper_ids in ranked_ids, ordered from MOST central and directly relevant to least relevant.`,
                'STRICT RELEVANCE & TRAP RULES:',
                '1. A paper is relevant ONLY if its title/abstract genuinely studies, proposes, evaluates, or directly addresses the requested topic, method, domain, and any stated constraints.',
                '2. Exclude papers that merely share 1-2 superficial keywords in an unrelated problem or domain.',
                '3. TRAP PROTECTION: If NONE of the candidate papers genuinely address the requested topic (for example, the topic asks about a domain, phenomenon, or method not covered by any candidate), set abstain=true, give a 1-sentence reason, and return ranked_ids=[].',
                '4. If relevant papers exist, set abstain=false and include every genuinely relevant paper from the candidates (up to the limit) so recall and ranking precision are both high.',
                `\nCANDIDATE PAPERS:\n\n${candidateBlocks.join('\n\n')}`,
              ].join('\n'),
            },
          ],
        },
      ],
      jsonSchema: RERANK_SCHEMA,
    });

    const parsed = parseJsonObject(turn.text);
    if (!parsed) {
      return { ok: false, abstain: false, reason: '', rankedIds: [], inputTokens: turn.inputTokens, outputTokens: turn.outputTokens };
    }

    const abstainFlag = parsed.abstain === true;
    const reason = str(parsed.reason);
    const rankedIds = Array.isArray(parsed.ranked_ids)
      ? (parsed.ranked_ids as unknown[]).map(str).filter(Boolean)
      : [];

    return {
      ok: true,
      abstain: abstainFlag,
      reason,
      rankedIds,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
    };
  } catch {
    return { ok: false, abstain: false, reason: '', rankedIds: [], inputTokens: 0, outputTokens: 0 };
  }
}

function extractTopicText(input: Record<string, unknown>): string {
  for (const key of ['query', 'topic', 'question', 'prompt', 'description', 'title']) {
    const val = str(input[key]);
    if (val) return val;
  }
  return '';
}

function extractSeedPaperIds(input: Record<string, unknown>): string[] {
  const rawList = Array.isArray(input.paper_ids)
    ? input.paper_ids
    : Array.isArray(input.papers)
      ? input.papers
      : [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const id =
      typeof item === 'string'
        ? str(item)
        : item && typeof item === 'object'
          ? str((item as Record<string, unknown>).paper_id ?? (item as Record<string, unknown>).id)
          : '';
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function scorePaperRelevance(
  queryTerms: string[],
  queryBigrams: string[],
  paper: { title: string; abstract: string; snippets: string[] },
): { matchedCount: number; coverage: number; titleMatches: number; bigramMatches: number; lexicalScore: number } {
  if (queryTerms.length === 0) {
    return { matchedCount: 0, coverage: 1, titleMatches: 0, bigramMatches: 0, lexicalScore: 0 };
  }

  const titleText = normalizeForMatch(paper.title);
  const fullText = normalizeForMatch([paper.title, paper.abstract, ...paper.snippets].join(' '));
  const titleTokenSet = new Set(uniqueContentTerms(paper.title));
  const fullTokenSet = new Set(uniqueContentTerms(fullText));

  let matchedCount = 0;
  let titleMatches = 0;
  let weightedSum = 0;
  let totalWeight = 0;

  for (const term of queryTerms) {
    const weight = term.length >= 6 ? 1.5 : 1.0;
    totalWeight += weight;

    const inTitle = titleTokenSet.has(term) || (term.length >= 4 && titleText.includes(term));
    const inFull = inTitle || fullTokenSet.has(term) || (term.length >= 4 && fullText.includes(term));
    if (inFull) {
      matchedCount += 1;
      weightedSum += weight;
    }
    if (inTitle) {
      titleMatches += 1;
    }
  }

  let bigramMatches = 0;
  for (const bg of queryBigrams) {
    if (fullText.includes(bg)) {
      bigramMatches += 1;
    }
  }

  const coverage = totalWeight > 0 ? weightedSum / totalWeight : 0;
  const lexicalScore =
    coverage * 2.0 +
    (titleMatches / Math.max(1, queryTerms.length)) * 1.2 +
    Math.min(bigramMatches, 3) * 0.35;

  return { matchedCount, coverage, titleMatches, bigramMatches, lexicalScore };
}

function firstAuthorLastName(authors: string[]): string {
  if (!authors.length) return '';
  const first = authors[0].trim();
  if (!first) return '';
  if (first.includes(',')) {
    return normalizeForMatch(first.split(',')[0]).replace(/[^a-z0-9\s]/g, '').trim();
  }
  const parts = first.split(/\s+/).filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  return normalizeForMatch(last).replace(/[^a-z0-9\s]/g, '').trim();
}

function extractReferencesBlock(fullText: string): string {
  if (!fullText) return '';
  const blocks = fullText.split(/\n\n(?=## )/);
  const refBlocks = blocks.filter((block) => {
    const header = block.split('\n', 1)[0] ?? '';
    return /^##\s*(?:\d+\.?\s*)?(?:references|bibliography|works cited)/i.test(header);
  });
  if (refBlocks.length > 0) {
    return refBlocks.join('\n\n');
  }

  // Fallback for plain text without markdown headings
  const match = fullText.match(/\n(?:\d+\.?\s*)?(?:REFERENCES|References|Bibliography)\s*\n([\s\S]+)$/);
  if (match && match[1]) {
    return match[1];
  }
  return fullText;
}

function extractTitleFromFullText(fullText: string): string {
  if (!fullText) return '';
  const blocks = fullText.split(/\n\n(?=## )/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    if (/^##\s*(?:title and abstract|front matter)/i.test(lines[0])) {
      const candidate = lines[1].replace(/^title:\s*/i, '').trim();
      if (candidate.length >= 4 && candidate.length <= 260) {
        return candidate;
      }
    }
  }
  return '';
}

function hasArxivIdMention(text: string, citedId: string): boolean {
  const base = stripArxivVersion(citedId);
  if (!base || base.length < 4) return false;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(^|[^a-zA-Z0-9._-])${escaped}(?:v\\d+)?(?![a-zA-Z0-9])`, 'i');
  return pattern.test(text);
}

function containsWord(haystack: string, word: string): boolean {
  if (!word) return false;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b`, 'i').test(haystack);
}

/**
 * Checks whether a citing paper's references/body text cites `citedPaper`
 * via either explicit arXiv ID or normalized title (+ author verification for short/partial titles).
 */
export function doesTextCitePaper(
  citingFullText: string,
  citingReferencesText: string,
  citedPaper: { paper_id: string; title: string; authors: string[]; year: number },
): boolean {
  if (!citingFullText && !citingReferencesText) return false;

  // 1. Direct arXiv ID mention anywhere in references or full body
  if (
    hasArxivIdMention(citingReferencesText, citedPaper.paper_id) ||
    hasArxivIdMention(citingFullText, citedPaper.paper_id)
  ) {
    return true;
  }

  const refSource = citingReferencesText || citingFullText;
  const normRef = normalizeForMatch(refSource);
  const cleanTitle = normalizeForMatch(citedPaper.title).replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanTitle || !normRef) return false;

  const normRefAlpha = normRef.replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ');
  const authorLast = firstAuthorLastName(citedPaper.authors);
  const titleWords = cleanTitle.split(' ').filter(Boolean);

  // 2. Full normalized title match in References
  if (titleWords.length >= 3 && cleanTitle.length >= 16) {
    if (normRefAlpha.includes(cleanTitle)) {
      return true;
    }
  } else if (cleanTitle.length >= 3 && authorLast.length >= 2) {
    // Short title (e.g. "BERT", "LoRA", "REALM"): require title + first author nearby in References
    const escapedTitle = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const titleRegex = new RegExp(`\\b${escapedTitle}\\b`, 'g');
    let m: RegExpExecArray | null;
    while ((m = titleRegex.exec(normRefAlpha)) !== null) {
      const start = Math.max(0, m.index - 220);
      const end = Math.min(normRefAlpha.length, m.index + cleanTitle.length + 220);
      const windowText = normRefAlpha.slice(start, end);
      if (containsWord(windowText, authorLast)) {
        return true;
      }
    }
  }

  // 3. Main title before subtitle colon (e.g. "Main Title: Detailed Subtitle") + author/year check
  if (citedPaper.title.includes(':')) {
    const mainPart = normalizeForMatch(citedPaper.title.split(':')[0])
      .replace(/[^\w\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const mainWords = mainPart.split(' ').filter(Boolean);
    if (mainWords.length >= 4 && mainPart.length >= 20) {
      const idx = normRefAlpha.indexOf(mainPart);
      if (idx !== -1) {
        if (!authorLast || authorLast.length < 2) return true;
        const win = normRefAlpha.slice(Math.max(0, idx - 260), Math.min(normRefAlpha.length, idx + mainPart.length + 260));
        if (containsWord(win, authorLast) || (citedPaper.year > 0 && win.includes(String(citedPaper.year)))) {
          return true;
        }
      }
    }
  }

  // 4. Token-window fuzzy match for PDF-mangled reference titles (>= 3 distinctive terms)
  const distinctive = uniqueContentTerms(citedPaper.title).filter((t) => t.length >= 4);
  if (distinctive.length >= 3 && authorLast.length >= 2) {
    const escapedAuthor = authorLast.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const authorRegex = new RegExp(`\\b${escapedAuthor}\\b`, 'g');
    let m: RegExpExecArray | null;
    while ((m = authorRegex.exec(normRefAlpha)) !== null) {
      const win = normRefAlpha.slice(Math.max(0, m.index - 120), Math.min(normRefAlpha.length, m.index + 360));
      const matched = distinctive.filter((t) => win.includes(t)).length;
      if (matched >= Math.max(3, Math.ceil(distinctive.length * 0.75))) {
        return true;
      }
    }
  }

  return false;
}

export async function solveMember1Task(
  task: BenchTask,
  toolsUrl: string,
  opts: Member1SolverOptions,
): Promise<SolveResult> {
  if (!(MEMBER1_TASK_TYPES as readonly string[]).includes(task.type)) {
    throw new Error(`task type ${task.type} is not a Member 1 task`);
  }

  const fetchImpl: FetchLike = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const baseUrl = toolsUrl.replace(/\/+$/, '');
  const maxCalls = opts.maxToolCalls === null ? Number.POSITIVE_INFINITY : Math.max(0, opts.maxToolCalls);
  let calls = 0;
  const toolLog: string[] = [];
  const cache = new Map<string, unknown>();
  const knownIds = new Set<string>();

  const budgetLeft = () => (Number.isFinite(maxCalls) ? Math.max(0, maxCalls - calls) : Number.POSITIVE_INFINITY);
  const canCall = () => calls < maxCalls;

  async function invokeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const cacheKey = `${name}:${JSON.stringify(Object.keys(args).sort().map((k) => [k, args[k]]))}`;
    if (cache.has(cacheKey)) {
      toolLog.push(`${name}(${JSON.stringify(args)}) (cached)`);
      return cache.get(cacheKey);
    }
    if (!canCall()) return undefined;
    calls += 1;
    try {
      const resp = await fetchImpl(`${baseUrl}/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(60_000),
      });
      const payload = (await resp.json()) as { result?: unknown; error?: string } | null;
      const ok = Boolean(resp.ok && payload && payload.error === undefined && 'result' in payload);
      toolLog.push(`${name}(${JSON.stringify(args)})${ok ? '' : ' -> error'}`);
      if (!ok) return undefined;
      cache.set(cacheKey, payload!.result);
      return payload!.result;
    } catch {
      toolLog.push(`${name}(${JSON.stringify(args)}) -> error`);
      return undefined;
    }
  }

  async function callSearch(query: string, k: number): Promise<RawSearchHit[]> {
    const res = await invokeTool('search', { query, k });
    if (!Array.isArray(res)) return [];
    const hits: RawSearchHit[] = [];
    for (const raw of res as Array<Record<string, unknown>>) {
      const id = str(raw?.paper_id);
      if (!id) continue;
      knownIds.add(id);
      hits.push({
        paper_id: id,
        title: str(raw?.title),
        section: str(raw?.section),
        snippet: str(raw?.snippet),
        score: typeof raw?.score === 'number' ? raw.score : 0,
      });
    }
    return hits;
  }

  async function callGetMetadata(paperId: string): Promise<PaperMetadata | null> {
    const res = await invokeTool('get_metadata', { paper_id: paperId });
    if (!res || typeof res !== 'object') return null;
    const m = res as Record<string, unknown>;
    const id = str(m.paper_id) || paperId;
    knownIds.add(id);
    return {
      paper_id: id,
      title: str(m.title),
      authors: Array.isArray(m.authors) ? m.authors.map(str).filter(Boolean) : [],
      year: typeof m.year === 'number' ? m.year : Number(m.year) || 0,
      abstract: str(m.abstract),
      sections: [],
    };
  }

  async function callListSections(paperId: string): Promise<string[]> {
    const res = await invokeTool('list_sections', { paper_id: paperId });
    knownIds.add(paperId);
    return Array.isArray(res) ? res.map(str).filter(Boolean) : [];
  }

  async function callRead(paperId: string, section?: string): Promise<string> {
    const args: Record<string, unknown> = section ? { paper_id: paperId, section } : { paper_id: paperId };
    const res = await invokeTool('read', args);
    knownIds.add(paperId);
    return typeof res === 'string' ? res : '';
  }

  const baseTrace = () => ({
    agent: 'paperpilot-member1',
    task_type: task.type,
    steps: calls,
    budget_limit: opts.maxToolCalls,
    tool_log: toolLog,
  });

  const input = (task.input ?? {}) as Record<string, unknown>;

  // ---------------------------------------------------------------- find_papers
  if (task.type === 'find_papers') {
    const query = extractTopicText(input);
    const limitRaw = Number(input.k ?? input.top_k ?? input.limit ?? MAX_FIND_PAPERS);
    const maxResults =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(Math.floor(limitRaw), MAX_FIND_PAPERS)
        : MAX_FIND_PAPERS;

    if (!query) {
      return {
        abstain: true,
        output: { reason: 'No query or topic provided for find_papers.' },
        trace: baseTrace(),
      };
    }

    const maxSearchQueries = Number.isFinite(maxCalls)
      ? maxCalls >= 14
        ? 4
        : maxCalls >= 8
          ? 3
          : 2
      : 4;

    let llmInputTokens = 0;
    let llmOutputTokens = 0;

    let searchQueries: string[];
    if (opts.model) {
      const expanded = await expandSearchQueriesWithModel(query, opts.model, maxSearchQueries);
      searchQueries = expanded.queries;
      llmInputTokens += expanded.inputTokens;
      llmOutputTokens += expanded.outputTokens;
    } else {
      searchQueries = buildSearchQueries(query).slice(0, maxSearchQueries);
    }

    const candidates = new Map<string, CandidateRecord>();

    for (const q of searchQueries) {
      if (!canCall()) break;
      const hits = await callSearch(q, 15);
      const seenInQuery = new Set<string>();
      hits.forEach((hit, rankIdx) => {
        const existing = candidates.get(hit.paper_id);
        const isFirstInQuery = !seenInQuery.has(hit.paper_id);
        const rrfBoost = isFirstInQuery ? 1 / (20 + rankIdx + 1) : 0;
        seenInQuery.add(hit.paper_id);

        if (existing) {
          existing.rrfScore += rrfBoost;
          existing.maxRawScore = Math.max(existing.maxRawScore, hit.score);
          existing.hitCount += 1;
          if (isFirstInQuery) existing.queryCount += 1;
          if (!existing.title && hit.title) existing.title = hit.title;
          if (hit.snippet && !existing.snippets.includes(hit.snippet)) {
            existing.snippets.push(hit.snippet);
          }
        } else {
          candidates.set(hit.paper_id, {
            paper_id: hit.paper_id,
            title: hit.title,
            year: 0,
            authors: [],
            abstract: '',
            snippets: hit.snippet ? [hit.snippet] : [],
            rrfScore: rrfBoost,
            maxRawScore: hit.score,
            hitCount: 1,
            queryCount: 1,
          });
        }
      });
    }

    if (candidates.size === 0) {
      return {
        abstain: true,
        output: { reason: `No matching papers found in the closed corpus for "${query}".` },
        trace: {
          ...baseTrace(),
          input_tokens: llmInputTokens,
          output_tokens: llmOutputTokens,
        },
      };
    }

    // Pre-rank candidates across multi-query RRF + multi-query consensus + lexical relevance
    const queryTerms = uniqueContentTerms(query);
    const queryBigrams = extractBigrams(tokenizeContent(query));

    const preRanked = [...candidates.values()].sort((a, b) => {
      const aLex = scorePaperRelevance(queryTerms, queryBigrams, a).lexicalScore;
      const bLex = scorePaperRelevance(queryTerms, queryBigrams, b).lexicalScore;
      const aTotal = a.rrfScore * 16 + a.queryCount * 0.35 + aLex * 0.5;
      const bTotal = b.rrfScore * 16 + b.queryCount * 0.35 + bLex * 0.5;
      return bTotal - aTotal || b.maxRawScore - a.maxRawScore;
    });

    // Hydrate top candidates with get_metadata within remaining tool budget so abstracts are inspected
    const maxToHydrate = Math.min(preRanked.length, Math.max(maxResults, 11), budgetLeft());
    for (const cand of preRanked.slice(0, maxToHydrate)) {
      if (!canCall()) break;
      const meta = await callGetMetadata(cand.paper_id);
      if (meta) {
        if (meta.title) cand.title = meta.title;
        if (meta.abstract) cand.abstract = meta.abstract;
        if (meta.year) cand.year = meta.year;
        if (meta.authors.length) cand.authors = meta.authors;
      }
    }

    // If Gemini model is available, semantically judge & rerank hydrated candidates (with strict ID verification)
    if (opts.model) {
      const rerank = await rerankCandidatesWithModel(query, preRanked, maxResults, opts.model);
      llmInputTokens += rerank.inputTokens;
      llmOutputTokens += rerank.outputTokens;

      if (rerank.ok) {
        const seenIds = new Set<string>();
        const seenTitles = new Set<string>();
        const verifiedIds: string[] = [];
        let droppedUnknown = 0;

        for (const id of rerank.rankedIds) {
          if (!knownIds.has(id)) {
            droppedUnknown += 1;
            continue;
          }
          if (seenIds.has(id)) continue;
          const cand = candidates.get(id);
          const normTitle = cand?.title ? normalizeForMatch(cand.title) : '';
          if (normTitle && seenTitles.has(normTitle)) continue;
          seenIds.add(id);
          if (normTitle) seenTitles.add(normTitle);
          verifiedIds.push(id);
          if (verifiedIds.length >= maxResults) break;
        }

        if (rerank.abstain || verifiedIds.length === 0) {
          return {
            abstain: true,
            output: {
              reason:
                rerank.reason ||
                `None of the retrieved corpus papers genuinely address "${query}". Abstaining to avoid off-topic recommendations.`,
            },
            trace: {
              ...baseTrace(),
              model: opts.model.name,
              input_tokens: llmInputTokens,
              output_tokens: llmOutputTokens,
              checks: {
                queries_run: searchQueries.length,
                candidates_considered: candidates.size,
                relevant_kept: 0,
                dropped_unknown_ids: droppedUnknown,
                reranker: 'gemini',
              },
            },
          };
        }

        return {
          abstain: false,
          output: { ranked_ids: verifiedIds },
          trace: {
            ...baseTrace(),
            model: opts.model.name,
            input_tokens: llmInputTokens,
            output_tokens: llmOutputTokens,
            checks: {
              queries_run: searchQueries.length,
              candidates_considered: candidates.size,
              relevant_kept: verifiedIds.length,
              dropped_unknown_ids: droppedUnknown,
              reranker: 'gemini',
            },
          },
        };
      }
    }

    // Deterministic lexical fallback (used when no model is supplied or if model output is unparseable)
    const scored = preRanked.map((cand) => {
      const rel = scorePaperRelevance(queryTerms, queryBigrams, cand);
      const combinedScore = rel.lexicalScore + cand.rrfScore * 12 + Math.min(cand.hitCount, 4) * 0.1;
      return { cand, rel, combinedScore };
    });

    scored.sort((a, b) => b.combinedScore - a.combinedScore);

    const minTermsRequired = queryTerms.length >= 3 ? 2 : queryTerms.length >= 1 ? 1 : 0;
    const relevant = scored.filter(({ rel }) => {
      if (queryTerms.length === 0) return true;
      if (rel.bigramMatches >= 1 && rel.matchedCount >= 1) return true;
      if (rel.matchedCount >= minTermsRequired && rel.coverage >= 0.3) return true;
      if (queryTerms.length === 2 && rel.matchedCount >= 1 && rel.titleMatches >= 1) return true;
      return false;
    });

    if (relevant.length === 0) {
      return {
        abstain: true,
        output: {
          reason: `None of the retrieved corpus papers meaningfully address "${query}". Abstaining to avoid off-topic recommendations.`,
        },
        trace: {
          ...baseTrace(),
          checks: {
            queries_run: searchQueries.length,
            candidates_considered: candidates.size,
            relevant_kept: 0,
            reranker: 'lexical',
          },
        },
      };
    }

    const seenTitles = new Set<string>();
    const ranked_ids: string[] = [];
    for (const { cand } of relevant) {
      const normTitle = normalizeForMatch(cand.title);
      if (normTitle && seenTitles.has(normTitle)) continue;
      if (normTitle) seenTitles.add(normTitle);
      ranked_ids.push(cand.paper_id);
      if (ranked_ids.length >= maxResults) break;
    }

    return {
      abstain: false,
      output: { ranked_ids },
      trace: {
        ...baseTrace(),
        checks: {
          queries_run: searchQueries.length,
          candidates_considered: candidates.size,
          relevant_kept: ranked_ids.length,
          reranker: 'lexical',
        },
      },
    };
  }

  // ---------------------------------------------------------------- citation_links
  const seedIds = extractSeedPaperIds(input);
  for (const id of seedIds) knownIds.add(id);

  let candidateIds = [...seedIds];
  if (candidateIds.length === 0) {
    const query = extractTopicText(input);
    if (!query) {
      return {
        abstain: true,
        output: { reason: 'No paper IDs or query provided for citation_links.' },
        trace: baseTrace(),
      };
    }
    const hits = await callSearch(query, 6);
    const seen = new Set<string>();
    for (const h of hits) {
      if (!seen.has(h.paper_id)) {
        seen.add(h.paper_id);
        candidateIds.push(h.paper_id);
      }
    }
  }

  if (candidateIds.length === 0) {
    return {
      abstain: true,
      output: { reason: 'No candidate papers found in the closed corpus for citation_links.' },
      trace: baseTrace(),
    };
  }

  const metadataMap = new Map<string, { paper_id: string; title: string; authors: string[]; year: number }>();
  const fullTextMap = new Map<string, string>();
  const refTextMap = new Map<string, string>();

  // Strategy: if 2 * N <= remaining budget, fetch exact metadata + read full paper for each paper (2 calls/paper).
  // Otherwise prioritize reading each paper first (1 call/paper, which gives both title & References),
  // then fill metadata with any leftover calls.
  const canFetchAllMetaAndRead = candidateIds.length * 2 <= budgetLeft();

  if (canFetchAllMetaAndRead) {
    for (const paperId of candidateIds) {
      if (!canCall()) break;
      const meta = await callGetMetadata(paperId);
      if (meta) {
        metadataMap.set(paperId, {
          paper_id: meta.paper_id,
          title: meta.title,
          authors: meta.authors,
          year: meta.year,
        });
      }
    }
  }

  let papersRead = 0;
  for (const paperId of candidateIds) {
    if (!canCall()) break;
    // Whole-paper read returns all sections (including References) in 1 call.
    let fullText = await callRead(paperId);
    let refText = fullText ? extractReferencesBlock(fullText) : '';

    // Fallback if a backend requires an explicit section name for read()
    if (!fullText && canCall()) {
      const sections = await callListSections(paperId);
      const refSection =
        sections.find((s) => /referen|bibliograph|works cited/i.test(s)) ??
        sections.find((s) => /related|intro|method|result|discuss/i.test(s)) ??
        sections[0];
      if (refSection && canCall()) {
        refText = await callRead(paperId, refSection);
        fullText = refText;
      }
    }

    if (fullText || refText) {
      papersRead += 1;
      fullTextMap.set(paperId, fullText);
      refTextMap.set(paperId, refText);

      if (!metadataMap.has(paperId)) {
        metadataMap.set(paperId, {
          paper_id: paperId,
          title: extractTitleFromFullText(fullText),
          authors: [],
          year: 0,
        });
      }
    }
  }

  // If we skipped upfront metadata due to tight budget, hydrate any remaining metadata slots
  if (!canFetchAllMetaAndRead) {
    for (const paperId of candidateIds) {
      if (!canCall()) break;
      const existing = metadataMap.get(paperId);
      if (existing && existing.title && existing.authors.length > 0) continue;
      const meta = await callGetMetadata(paperId);
      if (meta) {
        metadataMap.set(paperId, {
          paper_id: meta.paper_id,
          title: meta.title,
          authors: meta.authors,
          year: meta.year,
        });
      }
    }
  }

  if (papersRead === 0) {
    return {
      abstain: true,
      output: { reason: 'Could not read any candidate paper sections from the closed corpus.' },
      trace: baseTrace(),
    };
  }

  const validIds = new Set<string>(candidateIds);
  const rawEdges: CitationEdge[] = [];

  for (const citingId of candidateIds) {
    const citingFull = fullTextMap.get(citingId) ?? '';
    const citingRef = refTextMap.get(citingId) ?? '';
    if (!citingFull && !citingRef) continue;

    for (const citedId of candidateIds) {
      if (citedId === citingId) continue;
      const citedMeta = metadataMap.get(citedId) ?? {
        paper_id: citedId,
        title: '',
        authors: [],
        year: 0,
      };
      if (doesTextCitePaper(citingFull, citingRef, citedMeta)) {
        rawEdges.push([citingId, citedId]);
      }
    }
  }

  const edges = extractInCorpusCitationEdges(rawEdges, validIds);

  return {
    abstain: false,
    output: { edges },
    trace: {
      ...baseTrace(),
      checks: {
        candidate_papers: candidateIds.length,
        papers_read: papersRead,
        edges_verified: edges.length,
      },
    },
  };
}
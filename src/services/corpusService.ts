/**
 * Member 1 Owner: Closed-Corpus Retrieval Service
 *
 * Wraps the 4 PaperPilot-Bench closed-corpus retrieval tools:
 *   1. search(query, k)
 *   2. read(paper_id, section)
 *   3. list_sections(paper_id)
 *   4. get_metadata(paper_id)
 *
 * Enforces a strict 15-call budget per query, builds relevance-ranked IDs,
 * and extracts verified in-corpus [citing, cited] citation edges.
 */

import type {
  CitationEdge,
  CorpusRetrievalBundle,
  CorpusSearchHit,
  PaperMetadata,
} from '../types/paperpilot';
import { extractInCorpusCitationEdges } from '../utils/paperpilotUtils';

export const MAX_TOOL_CALLS_PER_QUERY = 15;

export class ToolBudgetExceededError extends Error {
  readonly limit: number;
  readonly attemptedTool: string;

  constructor(attemptedTool: string, limit: number = MAX_TOOL_CALLS_PER_QUERY) {
    super(
      `Closed-corpus tool budget exceeded (${limit} calls max per query) when calling "${attemptedTool}".`
    );
    this.name = 'ToolBudgetExceededError';
    this.limit = limit;
    this.attemptedTool = attemptedTool;
  }
}

export interface CorpusToolBackend {
  search(query: string, k: number): Promise<CorpusSearchHit[]>;
  read(paper_id: string, section: string): Promise<string>;
  list_sections(paper_id: string): Promise<string[]>;
  get_metadata(paper_id: string): Promise<PaperMetadata | null>;
  get_references?(paper_id: string): Promise<string[]>;
}

export interface CorpusToolClient extends CorpusToolBackend {
  getCallCount(): number;
  getRemainingBudget(): number;
}

/**
 * Default backend stub returning empty closed-corpus responses until live retrieval
 * is connected. Zero hardcoded fake papers.
 */
const defaultBackend: CorpusToolBackend = {
  async search(_query: string, _k: number): Promise<CorpusSearchHit[]> {
    // TODO (Member 1): Connect to backend /tools proxy or OpenAlex fallback
    return [];
  },

  async read(_paper_id: string, _section: string): Promise<string> {
    // TODO (Member 1): Connect to backend /tools proxy or OpenAlex fallback
    return '';
  },

  async list_sections(_paper_id: string): Promise<string[]> {
    // TODO (Member 1): Connect to backend /tools proxy or OpenAlex fallback
    return [];
  },

  async get_metadata(_paper_id: string): Promise<PaperMetadata | null> {
    // TODO (Member 1): Connect to backend /tools proxy or OpenAlex fallback
    return null;
  },
};

/**
 * Creates a budget-enforced retrieval client for a single user query.
 */
export function createCorpusSession(
  backendOverrides?: Partial<CorpusToolBackend>,
  maxCalls: number = MAX_TOOL_CALLS_PER_QUERY
): CorpusToolClient {
  const backend: CorpusToolBackend = {
    ...defaultBackend,
    ...backendOverrides,
  };

  let callCount = 0;

  function consumeCall(toolName: string): void {
    if (callCount >= maxCalls) {
      throw new ToolBudgetExceededError(toolName, maxCalls);
    }
    callCount += 1;
  }

  return {
    async search(query: string, k = 8): Promise<CorpusSearchHit[]> {
      consumeCall('search');
      return backend.search(query, k);
    },

    async read(paper_id: string, section: string): Promise<string> {
      consumeCall('read');
      return backend.read(paper_id, section);
    },

    async list_sections(paper_id: string): Promise<string[]> {
      consumeCall('list_sections');
      return backend.list_sections(paper_id);
    },

    async get_metadata(paper_id: string): Promise<PaperMetadata | null> {
      consumeCall('get_metadata');
      return backend.get_metadata(paper_id);
    },

    getCallCount(): number {
      return callCount;
    },

    getRemainingBudget(): number {
      return Math.max(0, maxCalls - callCount);
    },
  };
}

/**
 * Extracts verified `[citing_paper_id, cited_paper_id]` edges by scanning
 * retrieved paper body/reference sections for references to other paper IDs
 * in the active corpus.
 */
export function extractCitationLinks(
  sectionTexts: Record<string, Record<string, string>>,
  validIds: Set<string>,
  structuredRefs?: Record<string, string[]>
): CitationEdge[] {
  const rawEdges: CitationEdge[] = [];
  const candidateIds = Array.from(validIds);

  // 1. Text-based ID matching across retrieved sections
  for (const [citingId, sections] of Object.entries(sectionTexts)) {
    if (!validIds.has(citingId)) continue;
    const combinedText = Object.values(sections).join('\n');
    if (!combinedText) continue;

    for (const citedId of candidateIds) {
      if (citedId === citingId) continue;
      if (combinedText.includes(citedId)) {
        rawEdges.push([citingId, citedId]);
      }
    }
  }

  // 2. Structured reference IDs (e.g., OpenAlex referenced_works)
  if (structuredRefs) {
    for (const [citingId, refIds] of Object.entries(structuredRefs)) {
      if (!validIds.has(citingId)) continue;
      for (const citedId of refIds) {
        if (citedId !== citingId && validIds.has(citedId)) {
          rawEdges.push([citingId, citedId]);
        }
      }
    }
  }

  return extractInCorpusCitationEdges(rawEdges, validIds);
}

// Edited by Uzma on 2026-12-15
/**
 * Runs closed-corpus retrieval for a research topic within the strict 15-call budget.
 * Allocates budget across search -> metadata -> section reads, returning ranked paper IDs,
 * metadata, body section excerpts, and in-corpus citation edges.
 */
export async function retrieveCorpusForTopic(
  query: string,
  k = 6,
  backendOverrides?: Partial<CorpusToolBackend>
): Promise<CorpusRetrievalBundle> {
  const backend = backendOverrides ?? createOpenAlexBackend();
  const session = createCorpusSession(backend, MAX_TOOL_CALLS_PER_QUERY);
  const hits = await session.search(query, k);

  if (hits.length === 0) {
    return {
      ranked_ids: [],
      papers: [],
      section_texts: {},
      citation_edges: [],
    };
  }

  const rankedHits = [...hits].sort((a, b) => b.score - a.score);
  const ranked_ids = rankedHits.map((h) => h.paper_id);

  // Edited by Uzma on 2026-12-16
  const rawPapers: PaperMetadata[] = [];
  const section_texts: Record<string, Record<string, string>> = {};

  // Reserve budget to fetch metadata first, then read highest-signal sections
  const maxPapersToHydrate = Math.min(ranked_ids.length, 6);
  for (const paperId of ranked_ids.slice(0, maxPapersToHydrate)) {
    if (session.getRemainingBudget() <= 0) break;
    const meta = await session.get_metadata(paperId);
    if (!meta) continue;

    let sections = meta.sections;
    if ((!sections || sections.length === 0) && session.getRemainingBudget() > 0) {
      sections = await session.list_sections(paperId);
    }

    rawPapers.push({
      ...meta,
      sections: sections ?? [],
    });
  }

  const papers = deduplicatePapers(rawPapers);
  for (const paper of papers) {
    section_texts[paper.paper_id] = {};
  }

  // Read priority body/abstract sections with remaining budget
  const priorityPattern = /result|experiment|eval|method|limit|discuss|abstract|referen/i;
  for (const paper of papers) {
    if (session.getRemainingBudget() <= 0) break;
    const prioritized = [...paper.sections].sort((a, b) => {
      const aScore = priorityPattern.test(a) ? 0 : 1;
      const bScore = priorityPattern.test(b) ? 0 : 1;
      return aScore - bScore;
    });

    const targetSection = prioritized[0];
    if (!targetSection) continue;

    const text = await session.read(paper.paper_id, targetSection);
    if (text) {
      section_texts[paper.paper_id][targetSection] = text;
    }
  }

  const validIds = new Set(papers.map((p) => p.paper_id));

  // Collect structured in-corpus references from cached work metadata if supported
  const structuredRefs: Record<string, string[]> = {};
  if (backend.get_references) {
    for (const paper of papers) {
      structuredRefs[paper.paper_id] = await backend.get_references(paper.paper_id);
    }
  }

  const citation_edges = extractCitationLinks(section_texts, validIds, structuredRefs);

  return {
    ranked_ids: papers.map((p) => p.paper_id),
    papers,
    section_texts,
    citation_edges,
  };
}

/**
 * Fetches an individual section's text on demand for the Literature & Sections Explorer.
 */
// Edited by Uzma on 2026-12-16
export async function readPaperSection(
  paper_id: string,
  section: string,
  backendOverrides?: Partial<CorpusToolBackend>
): Promise<string> {
  // TODO (Member 1): Connect to backend /tools proxy or OpenAlex fallback - DONE
  const session = createCorpusSession(
    backendOverrides ?? createOpenAlexBackend(),
    1
  );
  return session.read(paper_id, section);
}


// Added by Uzma on 2026-12-15
/**
 * Deduplication & Relevance Helpers
*/
function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function deduplicateHits(hits: CorpusSearchHit[]): CorpusSearchHit[] {
  const seenIds = new Set<string>();
  const unique: CorpusSearchHit[] = [];

  for (const hit of hits) {
    if (!hit.paper_id || seenIds.has(hit.paper_id)) continue;
    seenIds.add(hit.paper_id);
    unique.push(hit);
  }

  return unique;
}

function deduplicatePapers(papers: PaperMetadata[]): PaperMetadata[] {
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const unique: PaperMetadata[] = [];

  for (const paper of papers) {
    const normTitle = normalizeTitle(paper.title || '');
    if (seenIds.has(paper.paper_id)) continue;
    if (normTitle && seenTitles.has(normTitle)) continue;

    seenIds.add(paper.paper_id);
    if (normTitle) seenTitles.add(normTitle);
    unique.push(paper);
  }

  return unique;
}

function scoreAndFilterRelevance(
  query: string,
  hits: CorpusSearchHit[],
  minScore = 0
): CorpusSearchHit[] {
  const keywords = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);

  return hits
    .map((hit) => {
      const snippet = (hit.snippet ?? '').toLowerCase();
      const matched = keywords.filter((kw) => snippet.includes(kw)).length;
      const keywordBoost = keywords.length > 0 ? matched / keywords.length : 0;
      const baseScore = typeof hit.score === 'number' ? hit.score : 0;
      return {
        ...hit,
        score: baseScore + keywordBoost * 0.25,
        _matched: matched,
      };
    })
    .filter(
      (item) =>
        keywords.length === 0 ||
        !item.snippet ||
        item._matched > 0 ||
        item.score >= minScore
    )
    .sort((a, b) => b.score - a.score)
    .map(({ _matched, ...rest }) => rest);
}


// Added by Uzma on 2026-12-15
/**
 * OpenAlex Backend Adapter
 */
function reconstructAbstract(invertedIndex?: Record<string, number[]> | null): string {
  if (!invertedIndex) return '';
  const words: Array<[number, string]> = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    for (const pos of positions) {
      words.push([pos, word]);
    }
  }
  words.sort((a, b) => a[0] - b[0]);
  return words.map(([, w]) => w).join(' ');
}

function normalizeOpenAlexId(rawId: string): string {
  return rawId.replace(/^https?:\/\/openalex\.org\//i, '').trim();
}

export function createOpenAlexBackend(mailto = 'paperpilot@example.com'): CorpusToolBackend {
  const workCache = new Map<string, any>();

  async function fetchWork(paperId: string): Promise<any | null> {
    const cleanId = normalizeOpenAlexId(paperId);
    if (workCache.has(cleanId)) return workCache.get(cleanId);

    const url = `https://api.openalex.org/works/${encodeURIComponent(cleanId)}?mailto=${encodeURIComponent(mailto)}`;
    const res = await fetch(url);
    if (!res.ok) return null;

    const data = await res.json();
    workCache.set(cleanId, data);
    return data;
  }

  return {
    async search(query: string, k = 8): Promise<CorpusSearchHit[]> {
      const url =
        `https://api.openalex.org/works?search=${encodeURIComponent(query)}` +
        `&per-page=${Math.min(Math.max(k * 2, 5), 25)}&mailto=${encodeURIComponent(mailto)}`;
      const res = await fetch(url);
      if (!res.ok) return [];

      const data = await res.json();
      const results: any[] = Array.isArray(data.results) ? data.results : [];

      const mapped: CorpusSearchHit[] = results.map((work, idx) => {
        const abstractText = reconstructAbstract(work.abstract_inverted_index);
        return {
          paper_id: normalizeOpenAlexId(work.id || `unknown_${idx}`),
          score: typeof work.relevance_score === 'number' ? work.relevance_score : 1 / (idx + 1),
          snippet: work.title
            ? `${work.title}${abstractText ? ` — ${abstractText.slice(0, 220)}` : ''}`
            : abstractText.slice(0, 220) || undefined,
        };
      });

      const deduped = deduplicateHits(mapped);
      return scoreAndFilterRelevance(query, deduped).slice(0, k);
    },

    async get_metadata(paper_id: string): Promise<PaperMetadata | null> {
      const work = await fetchWork(paper_id);
      if (!work) return null;

      const abstractText = reconstructAbstract(work.abstract_inverted_index);

      return {
        paper_id: normalizeOpenAlexId(work.id || paper_id),
        title: work.title || 'Untitled Paper',
        authors: Array.isArray(work.authorships)
          ? work.authorships.map((a: any) => a?.author?.display_name).filter(Boolean)
          : [],
        year: typeof work.publication_year === 'number' ? work.publication_year : 0,
        abstract: abstractText,
        sections: abstractText ? ['abstract'] : [],
      };
    },

    async list_sections(paper_id: string): Promise<string[]> {
      const work = await fetchWork(paper_id);
      if (!work) return [];
      return work.abstract_inverted_index ? ['abstract'] : [];
    },

    async read(paper_id: string, section: string): Promise<string> {
      const work = await fetchWork(paper_id);
      if (!work) return '';
      if (section.toLowerCase() === 'abstract') {
        return reconstructAbstract(work.abstract_inverted_index);
      }
      return '';
    },

    async get_references(paper_id: string): Promise<string[]> {
      const work = await fetchWork(paper_id);
      if (!work || !Array.isArray(work.referenced_works)) return [];
      return work.referenced_works
        .map((ref: unknown) => (typeof ref === 'string' ? normalizeOpenAlexId(ref) : ''))
        .filter(Boolean);
    },
  };
}
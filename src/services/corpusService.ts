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
  validIds: Set<string>
): CitationEdge[] {
  // TODO (Member 1): Supplement text-based extraction with structured reference IDs from backend /tools proxy or OpenAlex fallback
  const rawEdges: CitationEdge[] = [];
  const candidateIds = Array.from(validIds);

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

  return extractInCorpusCitationEdges(rawEdges, validIds);
}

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
  const session = createCorpusSession(backendOverrides, MAX_TOOL_CALLS_PER_QUERY);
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
  const papers: PaperMetadata[] = [];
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

    papers.push({
      ...meta,
      sections: sections ?? [],
    });
    section_texts[paperId] = {};
  }

  // Read priority body sections (Results / Experiments / Methodology / References) with remaining budget
  const priorityPattern = /result|experiment|eval|method|limit|discuss|referen/i;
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
  const citation_edges = extractCitationLinks(section_texts, validIds);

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
export async function readPaperSection(
  paper_id: string,
  section: string,
  backendOverrides?: Partial<CorpusToolBackend>
): Promise<string> {
  // TODO (Member 1): Connect to backend /tools proxy or OpenAlex fallback
  const session = createCorpusSession(backendOverrides, 1);
  return session.read(paper_id, section);
}

/**
 * Closed-corpus backend for Member 1's corpusService (offered by Member 2; optional).
 *
 * Implements corpusService's CorpusToolBackend interface against the PaperPilot-Bench
 * corpus tools, so retrieval returns real arXiv IDs from the closed corpus. The benchmark
 * rejects outside APIs (rule 1) and scores any ID outside the corpus as hallucinated, so
 * OpenAlex IDs such as "W2963403868" would score zero there.
 *
 * Use, on the server (the bench tools aren't reachable from the browser):
 *
 *   import { createBenchToolsBackend } from '../../server/member2/benchToolsBackend';
 *   const bundle = await retrieveCorpusForTopic(topic, 6, createBenchToolsBackend(toolsUrl));
 *
 * toolsUrl is the tools_url the bench sends with each /solve request, or
 * http://127.0.0.1:8765/tools for the console's unscoped development tools.
 *
 * corpusService's session already counts the 15-call budget, so this backend doesn't.
 * Errors from the tools (unknown paper, unknown section) come back as empty results,
 * matching the interface's "nothing found" values.
 */

import type { CorpusToolBackend } from '../../src/services/corpusService';
import type { CorpusSearchHit, PaperMetadata } from '../../src/types/paperpilot';

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  json(): Promise<unknown>;
}>;

export function createBenchToolsBackend(
  toolsUrl: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): CorpusToolBackend {
  const base = toolsUrl.replace(/\/+$/, '');

  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      const resp = await fetchImpl(`${base}/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
      });
      const payload = (await resp.json()) as { result?: unknown; error?: string } | null;
      return payload && payload.error === undefined ? payload.result : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    async search(query: string, k: number): Promise<CorpusSearchHit[]> {
      const result = await call('search', { query, k });
      if (!Array.isArray(result)) return [];
      return (result as Array<Record<string, unknown>>).map((hit) => ({
        paper_id: String(hit.paper_id ?? ''),
        score: typeof hit.score === 'number' ? hit.score : 0,
        snippet: typeof hit.snippet === 'string' ? hit.snippet : undefined,
      }));
    },

    async read(paper_id: string, section: string): Promise<string> {
      const result = await call('read', section ? { paper_id, section } : { paper_id });
      return typeof result === 'string' ? result : '';
    },

    async list_sections(paper_id: string): Promise<string[]> {
      const result = await call('list_sections', { paper_id });
      return Array.isArray(result) ? result.map(String) : [];
    },

    async get_metadata(paper_id: string): Promise<PaperMetadata | null> {
      const result = await call('get_metadata', { paper_id });
      if (!result || typeof result !== 'object') return null;
      const m = result as Record<string, unknown>;
      return {
        paper_id: String(m.paper_id ?? paper_id),
        title: String(m.title ?? ''),
        authors: Array.isArray(m.authors) ? m.authors.map(String) : [],
        year: typeof m.year === 'number' ? m.year : Number(m.year) || 0,
        abstract: String(m.abstract ?? ''),
        // get_metadata has no section list; corpusService calls list_sections when this is empty.
        sections: [],
      };
    },
  };
}

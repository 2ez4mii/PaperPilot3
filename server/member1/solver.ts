/**
 * Member 1: closed-corpus solvers for `find_papers` and `citation_links`.
 *
 * Connects to PaperPilot-Bench via `mountBenchRoutes(app, { member1: solveMember1Task })`:
 * - Uses only the closed-corpus tools (`search`, `get_metadata`, `list_sections`, `read`)
 *   via `createBenchToolsBackend(toolsUrl)` — zero external APIs (no OpenAlex).
 * - Enforces the per-query tool-call budget (`maxToolCalls`, default 15).
 * - Deduplicates search hits and hydrated metadata by `paper_id` and normalized title.
 * - Verifies all `citation_links` edges strictly against known in-corpus paper IDs,
 *   abstaining cleanly when no relevant papers or verified citation edges exist.
 */

import type { CitationEdge, CorpusSearchHit, PaperMetadata } from '../../src/types/paperpilot';
import { extractInCorpusCitationEdges } from '../../src/utils/paperpilotUtils';
import { createBenchToolsBackend } from '../member2/benchToolsBackend';
import type { BenchTask, SolveResult } from '../member2/solvers';
import { MEMBER1_TASK_TYPES } from '../member2/devAgentServer';

export interface Member1SolverOptions {
    maxToolCalls: number | null;
}

function str(v: unknown): string {
    return typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v).trim();
}

function normalizeTitle(title: string): string {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function deduplicateHits(hits: CorpusSearchHit[]): CorpusSearchHit[] {
    const seen = new Set<string>();
    const out: CorpusSearchHit[] = [];
    for (const h of hits) {
        const id = str(h.paper_id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({ ...h, paper_id: id });
    }
    return out;
}

function deduplicatePapers(papers: PaperMetadata[]): PaperMetadata[] {
    const seenIds = new Set<string>();
    const seenTitles = new Set<string>();
    const out: PaperMetadata[] = [];
    for (const p of papers) {
        const id = str(p.paper_id);
        if (!id || seenIds.has(id)) continue;
        const normTitle = normalizeTitle(p.title || '');
        if (normTitle && seenTitles.has(normTitle)) continue;
        seenIds.add(id);
        if (normTitle) seenTitles.add(normTitle);
        out.push({ ...p, paper_id: id });
    }
    return out;
}

function extractTopicText(input: Record<string, unknown>): string {
    for (const key of ['query', 'topic', 'question', 'prompt', 'title']) {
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

export async function solveMember1Task(
    task: BenchTask,
    toolsUrl: string,
    opts: Member1SolverOptions,
): Promise<SolveResult> {
    if (!(MEMBER1_TASK_TYPES as readonly string[]).includes(task.type)) {
        throw new Error(`task type ${task.type} is not a Member 1 task`);
    }

    const maxCalls = opts.maxToolCalls === null ? Number.POSITIVE_INFINITY : Math.max(0, opts.maxToolCalls);
    let calls = 0;
    const toolLog: string[] = [];
    const knownIds = new Set<string>();
    const rawBackend = createBenchToolsBackend(toolsUrl);

    const canCall = () => calls < maxCalls;

    async function callSearch(query: string, k: number): Promise<CorpusSearchHit[]> {
        if (!canCall()) return [];
        calls += 1;
        const res = await rawBackend.search(query, k);
        toolLog.push(`search(${JSON.stringify({ query, k })})`);
        for (const hit of res) {
            if (hit.paper_id) knownIds.add(str(hit.paper_id));
        }
        return res;
    }

    async function callGetMetadata(paperId: string): Promise<PaperMetadata | null> {
        if (!canCall()) return null;
        calls += 1;
        const res = await rawBackend.get_metadata(paperId);
        toolLog.push(`get_metadata(${JSON.stringify({ paper_id: paperId })})`);
        if (res?.paper_id) knownIds.add(str(res.paper_id));
        return res;
    }

    async function callListSections(paperId: string): Promise<string[]> {
        if (!canCall()) return [];
        calls += 1;
        const res = await rawBackend.list_sections(paperId);
        toolLog.push(`list_sections(${JSON.stringify({ paper_id: paperId })})`);
        knownIds.add(paperId);
        return res;
    }

    async function callRead(paperId: string, section: string): Promise<string> {
        if (!canCall()) return '';
        calls += 1;
        const res = await rawBackend.read(paperId, section);
        toolLog.push(`read(${JSON.stringify({ paper_id: paperId, section })})`);
        knownIds.add(paperId);
        return res;
    }

    const baseTrace = () => ({
        agent: 'paperpilot-member1',
        task_type: task.type,
        steps: calls,
        budget_limit: opts.maxToolCalls,
        tool_log: toolLog,
    });

    const input = (task.input ?? {}) as Record<string, unknown>;

    if (task.type === 'find_papers') {
        const query = extractTopicText(input);
        const limitRaw = Number(input.k ?? input.top_k ?? input.limit ?? 6);
        const k = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 10) : 6;

        if (!query) {
            return {
                abstain: true,
                output: { reason: 'No query or topic provided for find_papers.' },
                trace: baseTrace(),
            };
        }

        const rawHits = await callSearch(query, k);
        const hits = deduplicateHits(rawHits).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

        if (hits.length === 0) {
            return {
                abstain: true,
                output: { reason: `No matching papers found in the closed corpus for "${query}".` },
                trace: baseTrace(),
            };
        }

        const hydrated: PaperMetadata[] = [];
        for (const hit of hits.slice(0, k)) {
            if (!canCall()) break;
            const meta = await callGetMetadata(hit.paper_id);
            if (meta) {
                hydrated.push(meta);
            } else {
                hydrated.push({
                    paper_id: hit.paper_id,
                    title: '',
                    authors: [],
                    year: 0,
                    abstract: hit.snippet ?? '',
                    sections: [],
                });
            }
        }

        const papers = deduplicatePapers(hydrated);
        if (papers.length === 0) {
            return {
                abstain: true,
                output: { reason: 'Could not verify any corpus paper metadata.' },
                trace: baseTrace(),
            };
        }

        const scoreMap = new Map(hits.map((h) => [h.paper_id, h.score ?? 0]));
        const formatted = papers.map((p) => ({
            paper_id: p.paper_id,
            title: p.title,
            authors: p.authors,
            year: p.year,
            abstract: p.abstract,
            score: scoreMap.get(p.paper_id) ?? 0,
        }));

        return {
            abstain: false,
            output: {
                papers: formatted,
                paper_ids: formatted.map((p) => p.paper_id),
            },
            trace: {
                ...baseTrace(),
                checks: {
                    hits_found: hits.length,
                    papers_returned: formatted.length,
                },
            },
        };
    }

    // task.type === 'citation_links'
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
        const hits = deduplicateHits(await callSearch(query, 6));
        candidateIds = hits.map((h) => h.paper_id);
    }

    if (candidateIds.length === 0) {
        return {
            abstain: true,
            output: { reason: 'No candidate papers found in the closed corpus for citation_links.' },
            trace: baseTrace(),
        };
    }

    const sectionTexts: Record<string, Record<string, string>> = {};
    for (const paperId of candidateIds) {
        if (!canCall()) break;
        sectionTexts[paperId] = {};
        const sections = await callListSections(paperId);
        const refOrBody = sections.filter((sec) =>
            /referen|bibliograph|related|work|intro|method|discuss|conclu/i.test(sec),
        );
        const targetSections = (refOrBody.length > 0 ? refOrBody : sections).slice(0, 2);
        for (const sec of targetSections) {
            if (!canCall()) break;
            const text = await callRead(paperId, sec);
            if (text) {
                sectionTexts[paperId][sec] = text;
            }
        }
    }

    const rawEdges: CitationEdge[] = [];
    const validIds = new Set<string>([...knownIds, ...candidateIds]);
    const allIds = Array.from(validIds);

    for (const [citingId, sections] of Object.entries(sectionTexts)) {
        const combined = Object.values(sections).join('\n');
        if (!combined) continue;
        for (const citedId of allIds) {
            if (citedId === citingId) continue;
            if (combined.includes(citedId)) {
                rawEdges.push([citingId, citedId]);
            }
        }
    }

    const edges = extractInCorpusCitationEdges(rawEdges, validIds);
    if (edges.length === 0) {
        return {
            abstain: true,
            output: { reason: 'No in-corpus citation links could be verified from the inspected sections.' },
            trace: {
                ...baseTrace(),
                checks: {
                    candidate_papers: candidateIds.length,
                    edges_verified: 0,
                },
            },
        };
    }

    const links = edges.map(([source, target]) => ({
        source,
        target,
        citing_paper_id: source,
        cited_paper_id: target,
    }));

    return {
        abstain: false,
        output: {
            edges,
            links,
        },
        trace: {
            ...baseTrace(),
            checks: {
                candidate_papers: candidateIds.length,
                edges_verified: edges.length,
            },
        },
    };
}
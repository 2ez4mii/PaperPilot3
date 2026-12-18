import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
import type {
  ComparisonColumn,
  ComparisonRow,
  GroundedClaim,
  PaperMetadata,
} from './src/types/paperpilot';
import {
  NOT_REPORTED,
  filterSinglePartQuestions,
  validateComparisonRow,
  validateQuoteGrounding,
} from './src/utils/paperpilotUtils';
import { numbersBacked } from './server/member2/grounding';
import { mountBenchRoutes } from './server/member2/benchRoutes';
import { solveMember1Task } from './server/member1/solver';
import {
  filterSubstantiveOpenAlexWorks,
  filterSubstantivePapers,
  normalizeOpenAlexId,
  stripDebateFraming,
  stripJatsXml,
  type NormalizedAcademicPaper,
  type OpenAlexRawWork,
} from './src/services/corpusService';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

async function generateWithRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = /\b(429|500|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|deadline/i.test(msg);
      const dailyQuota = /PerDay|per day|daily/i.test(msg);
      if (!retryable || dailyQuota || attempt === maxAttempts - 1) {
        break;
      }
      const delayMs = Math.min(1500 * 2 ** attempt, 12_000);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check Settings > Secrets to verify your Gemini API key.'
    );
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function buildCorpusContext(
  papers: PaperMetadata[],
  sectionTexts: Record<string, Record<string, string>>
): string {
  return papers
    .map((paper) => {
      const sectionsMap = sectionTexts[paper.paper_id] ?? {};
      const sectionBlocks = Object.entries(sectionsMap)
        .filter(([, text]) => Boolean(text && text.trim()))
        .map(([secName, text]) => `  [Section: ${secName}]\n  ${text.trim()}`)
        .join('\n\n');

      return [
        `PAPER_ID: ${paper.paper_id}`,
        `TITLE (DO NOT QUOTE AS EVIDENCE): ${paper.title}`,
        `AUTHORS: ${paper.authors.join(', ')} | YEAR: ${paper.year}`,
        `AVAILABLE_SECTIONS: ${paper.sections.join(', ') || 'None'}`,
        `BODY_ABSTRACT: ${paper.abstract}`,
        sectionBlocks ? `BODY_SECTIONS:\n${sectionBlocks}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n========================================\n\n');
}

function getBodyTextsForPaper(
  paper: PaperMetadata,
  sectionTexts: Record<string, Record<string, string>>
): string[] {
  const texts: string[] = [];
  const secMap = sectionTexts[paper.paper_id] ?? {};
  for (const val of Object.values(secMap)) {
    if (val && val.trim()) {
      texts.push(val.trim());
    }
  }
  if (paper.abstract && paper.abstract.trim()) {
    texts.push(paper.abstract.trim());
  }
  return texts;
}

function sanitizeClaims(
  rawClaims: Array<{ text?: string; paper_id?: string; quote?: string }> | undefined,
  papersById: Map<string, PaperMetadata>,
  sectionTexts: Record<string, Record<string, string>>
): GroundedClaim[] {
  if (!Array.isArray(rawClaims)) return [];
  const verified: GroundedClaim[] = [];

  for (const item of rawClaims) {
    const paperId = typeof item?.paper_id === 'string' ? item.paper_id.trim() : '';
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    const quote = typeof item?.quote === 'string' ? item.quote.trim() : '';
    const paper = papersById.get(paperId);
    if (!paper || !text || !quote) continue;

    const bodyTexts = getBodyTextsForPaper(paper, sectionTexts);
    if (!validateQuoteGrounding(quote, paper, bodyTexts)) {
      continue;
    }
    // The bench scorer zeroes a claim whose numbers are not in its quote.
    if (!numbersBacked(text, quote)) {
      continue;
    }

    verified.push({
      text,
      paper_id: paper.paper_id,
      quote,
    });
  }

  return verified;
}

interface RawComparisonRowPayload {
  paper_id?: string;
  entries?: Array<{
    column_name?: string;
    value?: string;
    evidence?: string;
  }>;
}

function sanitizeComparisonRows(
  rawRows: RawComparisonRowPayload[] | undefined,
  papers: PaperMetadata[],
  columns: ComparisonColumn[],
  sectionTexts: Record<string, Record<string, string>>
): ComparisonRow[] {
  const papersById = new Map(papers.map((p) => [p.paper_id, p]));
  const rawById = new Map<string, RawComparisonRowPayload>();

  if (Array.isArray(rawRows)) {
    for (const row of rawRows) {
      if (row?.paper_id && papersById.has(row.paper_id)) {
        rawById.set(row.paper_id, row);
      }
    }
  }

  return papers.map((paper) => {
    const raw = rawById.get(paper.paper_id);
    const cells: Record<string, string | number> = {};
    const evidence: Record<string, string> = {};
    const bodyTexts = getBodyTextsForPaper(paper, sectionTexts);

    for (const col of columns) {
      const matched = raw?.entries?.find((e) => e.column_name === col.name);
      const val = matched?.value?.trim() ?? NOT_REPORTED;
      const ev = matched?.evidence?.trim() ?? '';

      cells[col.name] = val;
      // Only keep evidence that is found verbatim in the paper's body text.
      evidence[col.name] = ev && validateQuoteGrounding(ev, paper, bodyTexts) ? ev : '';
    }

    return validateComparisonRow(
      {
        paper_id: paper.paper_id,
        cells,
        evidence,
      },
      columns
    );
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, model: MODEL_NAME });
  });

  /**
   * Web-app academic literature search proxy (strictly separate from benchmark /solve).
   * Reformulates opinion/niche queries into scholarly search terms via Gemini,
   * queries OpenAlex (with automatic Crossref fallback on 429/sparse results),
   * filters for modern peer-reviewed articles with substantive abstracts, and
   * semantically reranks candidates to drop off-topic keyword collisions.
   */
  app.get('/api/corpus/search', async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const k = Math.min(Math.max(Number(req.query.k) || 8, 1), 15);
    if (!query) {
      res.json({ source: 'none', papers: [], reranked: false, expanded_queries: [] });
      return;
    }

    const mailto = 'paperpilot@example.com';
    const openAlexKey = process.env.OPENALEX_API_KEY?.trim();
    const perPage = Math.min(Math.max(k * 2, 12), 20);
    const cleanedFallback = stripDebateFraming(query);

    async function expandWebAcademicQueries(rawQuery: string): Promise<string[]> {
      const defaults = Array.from(
        new Set([cleanedFallback, rawQuery].filter((q) => q.trim().length > 0))
      );
      if (!process.env.GEMINI_API_KEY) return defaults;

      try {
        const ai = createGeminiClient();
        const resp = await generateWithRetry(
          () =>
            ai.models.generateContent({
              model: MODEL_NAME,
              contents: `User research query: "${rawQuery}"`,
              config: {
                systemInstruction: [
                  'Convert the user query into 3 concise English academic journal search queries (3 to 7 plain keywords each; no quotes, no boolean operators).',
                  'Strip debate or normative framing (such as "should be abolished", "should be banned", "pros and cons", "is it good").',
                  'Query 1: direct scholarly phrasing of the exact subject.',
                  'Query 2: closely related academic construct, institutional equivalent, or regional policy term (for example, for "No-Korean zones", include exclusionary zones / customer entry refusal / nationality discrimination in hospitality or tourism, or related "no-kids zone" exclusionary space research in South Korea).',
                  'Query 3: broader empirical/policy academic framing of the underlying phenomenon so peer-reviewed literature is found even for niche or regional topics.',
                ].join('\n'),
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    queries: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                  required: ['queries'],
                },
              },
            }),
          2
        );
        const parsed = JSON.parse((resp.text ?? '{}').trim()) as { queries?: string[] };
        const clean = (parsed.queries ?? [])
          .map((q) => (typeof q === 'string' ? q.replace(/["'`]/g, ' ').replace(/\s+/g, ' ').trim() : ''))
          .filter((q) => q.length >= 3)
          .slice(0, 3);
        return clean.length > 0 ? clean : defaults;
      } catch {
        return defaults;
      }
    }

    async function rerankWebAcademicPapers(
      rawQuery: string,
      candidates: NormalizedAcademicPaper[],
      limit: number
    ): Promise<{ papers: NormalizedAcademicPaper[]; reranked: boolean }> {
      if (candidates.length === 0 || !process.env.GEMINI_API_KEY) {
        return { papers: candidates.slice(0, limit), reranked: false };
      }

      const pool = candidates.slice(0, 20);
      const byId = new Map(pool.map((p) => [p.paper_id, p]));
      const digest = pool
        .map(
          (p, i) =>
            `[${i + 1}] ID: ${p.paper_id}\nTitle (${p.year || 'n/a'}): ${p.title}\nAbstract: ${p.abstract.slice(0, 360)}`
        )
        .join('\n\n');

      try {
        const ai = createGeminiClient();
        const resp = await generateWithRetry(
          () =>
            ai.models.generateContent({
              model: MODEL_NAME,
              contents: `User question/topic: "${rawQuery}"\n\nCandidate peer-reviewed papers:\n\n${digest}`,
              config: {
                systemInstruction: [
                  'Select and rank the most relevant candidate papers (up to the requested limit) that help answer or illuminate the user question/topic.',
                  'Include papers addressing the exact subject first, followed by papers studying closely related real-world phenomena, policies, or empirical mechanisms (for example, exclusionary zones, customer entry refusal, nationality/xenophobic discrimination in hospitality/tourism, or "no-kids zone" exclusion controversies when asked about "No-Korean zones").',
                  'REJECT papers that only share superficial filler words (such as "monarchy should be abolished", "capital punishment", or unrelated industries) and have no substantive connection to the topic.',
                  'Return ONLY exact IDs from the provided candidates. If zero candidates are substantively related, return an empty ranked_ids array.',
                ].join('\n'),
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    ranked_ids: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                  required: ['ranked_ids'],
                },
              },
            }),
          2
        );
        const parsed = JSON.parse((resp.text ?? '{}').trim()) as { ranked_ids?: string[] };
        const seen = new Set<string>();
        const ordered: NormalizedAcademicPaper[] = [];
        for (const id of parsed.ranked_ids ?? []) {
          const trimmed = typeof id === 'string' ? id.trim() : '';
          const match = byId.get(trimmed);
          if (match && !seen.has(match.paper_id)) {
            seen.add(match.paper_id);
            ordered.push(match);
          }
          if (ordered.length >= limit) break;
        }
        return { papers: ordered, reranked: true };
      } catch {
        return { papers: candidates.slice(0, limit), reranked: false };
      }
    }

    async function searchOpenAlex(
      q: string,
      filter: string
    ): Promise<{ ok: boolean; status: number; works: OpenAlexRawWork[] }> {
      const keyParam = openAlexKey ? `&api_key=${encodeURIComponent(openAlexKey)}` : '';
      const url =
        `https://api.openalex.org/works?search=${encodeURIComponent(q)}` +
        `&filter=${encodeURIComponent(filter)}` +
        `&per-page=${perPage}&mailto=${encodeURIComponent(mailto)}${keyParam}`;
      const r = await fetch(url);
      if (!r.ok) return { ok: false, status: r.status, works: [] };
      const data = (await r.json()) as { results?: OpenAlexRawWork[] };
      return { ok: true, status: r.status, works: Array.isArray(data.results) ? data.results : [] };
    }

    async function searchCrossref(q: string, filter: string): Promise<NormalizedAcademicPaper[]> {
      const url =
        `https://api.crossref.org/works?query=${encodeURIComponent(q)}` +
        `&filter=${encodeURIComponent(filter)}` +
        `&rows=${perPage}&select=DOI,title,author,published,abstract,reference&mailto=${encodeURIComponent(mailto)}`;
      const r = await fetch(url, {
        headers: { 'User-Agent': `PaperPilot/1.0 (mailto:${mailto})` },
      });
      if (!r.ok) return [];
      const data = (await r.json()) as {
        message?: {
          items?: Array<{
            DOI?: string;
            title?: string[];
            author?: Array<{ given?: string; family?: string; name?: string }>;
            published?: { 'date-parts'?: number[][] };
            abstract?: string;
            reference?: Array<{ DOI?: string }>;
            score?: number;
          }>;
        };
      };
      const items = data.message?.items ?? [];
      return items
        .map((item, idx): NormalizedAcademicPaper | null => {
          const doi = typeof item.DOI === 'string' ? item.DOI.trim() : '';
          const title = Array.isArray(item.title) && item.title[0] ? String(item.title[0]).trim() : '';
          const abstract = stripJatsXml(item.abstract);
          if (!doi || !title || !abstract) return null;
          const authors = Array.isArray(item.author)
            ? item.author
                .map((a) => (a.name ? a.name.trim() : [a.given, a.family].filter(Boolean).join(' ').trim()))
                .filter(Boolean)
            : [];
          const year = item.published?.['date-parts']?.[0]?.[0] ?? 0;
          const references = Array.isArray(item.reference)
            ? item.reference
                .map((ref) => (typeof ref?.DOI === 'string' ? ref.DOI.trim() : ''))
                .filter(Boolean)
            : [];
          return {
            paper_id: doi,
            title,
            authors,
            year: typeof year === 'number' ? year : 0,
            abstract,
            references,
            score: typeof item.score === 'number' ? item.score : 1 / (idx + 1),
          };
        })
        .filter((p): p is NormalizedAcademicPaper => p !== null);
    }

    function dedupeNormalized(list: NormalizedAcademicPaper[]): NormalizedAcademicPaper[] {
      const seenId = new Set<string>();
      const seenTitle = new Set<string>();
      const out: NormalizedAcademicPaper[] = [];
      for (const p of list) {
        const normT = p.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (seenId.has(p.paper_id) || (normT && seenTitle.has(normT))) continue;
        seenId.add(p.paper_id);
        if (normT) seenTitle.add(normT);
        out.push(p);
      }
      return out;
    }

    try {
      const expandedQueries = await expandWebAcademicQueries(query);
      let openAlexRateLimited = false;
      const collectedOa: NormalizedAcademicPaper[] = [];

      // 1. Query OpenAlex across rewritten academic queries (bail cleanly on 429)
      for (const q of expandedQueries) {
        if (openAlexRateLimited) break;
        const primaryOa = await searchOpenAlex(q, 'has_abstract:true,type:article,publication_year:>1999');
        if (!primaryOa.ok) {
          if (primaryOa.status === 429) openAlexRateLimited = true;
          continue;
        }
        const filtered = filterSubstantiveOpenAlexWorks(primaryOa.works, 45);
        for (const [idx, { work, abstractText }] of filtered.entries()) {
          collectedOa.push({
            paper_id: normalizeOpenAlexId(work.id || `unknown_${idx}`),
            title: work.title || 'Untitled Paper',
            authors: Array.isArray(work.authorships)
              ? work.authorships
                  .map((a) => a?.author?.display_name)
                  .filter((n): n is string => Boolean(n))
              : [],
            year: typeof work.publication_year === 'number' ? work.publication_year : 0,
            abstract: abstractText,
            references: Array.isArray(work.referenced_works)
              ? work.referenced_works.map((r) => normalizeOpenAlexId(r)).filter(Boolean)
              : [],
            score: typeof work.relevance_score === 'number' ? work.relevance_score : 1 / (idx + 1),
          });
        }
      }

      let source = 'openalex';
      let pool = dedupeNormalized(collectedOa);

      // 2. Seamless Crossref search if OpenAlex was rate-limited (429) or yielded too few substantive articles
      if (pool.length < Math.min(k, 5)) {
        source = pool.length > 0 ? 'openalex+crossref' : 'crossref';
        const crBatches = await Promise.all(
          expandedQueries.map((q) =>
            searchCrossref(q, 'has-abstract:true,from-pub-date:2000-01-01,type:journal-article').then(
              (batch) => filterSubstantivePapers(batch, 45)
            )
          )
        );
        // Interleave results across the 3 queries so all 3 angles get represented in the rerank pool
        const interleaved: NormalizedAcademicPaper[] = [...pool];
        const maxLen = Math.max(...crBatches.map((b) => b.length), 0);
        for (let i = 0; i < maxLen; i += 1) {
          for (const batch of crBatches) {
            const item = batch[i];
            if (item) interleaved.push(item);
          }
        }
        pool = dedupeNormalized(interleaved);
      }

      // 3. Semantic reranking to keep genuinely relevant articles and drop keyword collisions
      const { papers: finalPapers, reranked } = await rerankWebAcademicPapers(query, pool, k);

      res.json({
        source,
        reranked,
        expanded_queries: expandedQueries,
        papers: finalPapers,
      });
    } catch (err) {
      console.error('Error in /api/corpus/search:', err);
      res.json({ source: 'error', papers: [], reranked: false, expanded_queries: [] });
    }
  });

  // Mount PaperPilot-Bench GET /health and POST /solve routes with Member 1 & Member 2 solvers
  try {
    mountBenchRoutes(app, { member1: solveMember1Task });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[bench] Skipping PaperPilot-Bench routes: ${message}`);
  }

  /**
   * Full PaperPilot-Bench grounded survey synthesis endpoint.
   * Performs: typed comparison extraction, verbatim-grounded claims,
   * single-part gap follow-ups, and trap abstention when corpus lacks evidence.
   */
  app.post('/api/gemini/survey', async (req, res) => {
    try {
      const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim() : '';
      const papers = (req.body?.papers ?? []) as PaperMetadata[];
      const sectionTexts = (req.body?.section_texts ?? {}) as Record<
        string,
        Record<string, string>
      >;
      const comparisonColumns = (req.body?.comparison_columns ?? []) as ComparisonColumn[];

      if (!topic) {
        res.status(400).json({ error: 'Survey topic or question cannot be empty.' });
        return;
      }

      if (!Array.isArray(papers) || papers.length === 0) {
        res.json({
          abstained: true,
          abstain_reason:
            'No matching papers were retrieved from the closed corpus for this topic. Abstaining to guarantee zero ungrounded claims or fabricated paper IDs.',
          comparison_rows: [],
          answer: '',
          claims: [],
          followup_questions: [],
        });
        return;
      }

      const ai = createGeminiClient();
      const corpusContext = buildCorpusContext(papers, sectionTexts);
      const validIds = papers.map((p) => p.paper_id);
      const columnSpecText = comparisonColumns
        .map((c) => {
          const details = [
            `type=${c.type}`,
            c.unit ? `unit=${c.unit}` : '',
            c.setting ? `setting=${c.setting}` : '',
            c.allowed && c.allowed.length > 0 ? `allowed=[${c.allowed.join(', ')}]` : '',
          ]
            .filter(Boolean)
            .join(', ');
          return `- ${c.name} (${details})`;
        })
        .join('\n');

      const prompt = [
        `RESEARCH TOPIC / QUESTION:\n${topic}`,
        `COMPARISON COLUMNS TO EXTRACT:\n${columnSpecText || 'None'}`,
        `CLOSED-CORPUS RETRIEVED PAPERS (VALID PAPER_IDS: ${validIds.join(', ')}):\n\n${corpusContext}`,
      ].join('\n\n');

      const response = await generateWithRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: prompt,
          config: {
          systemInstruction: [
            'You are PaperPilot, a strictly grounded academic research synthesis engine.',
            'MANDATORY GROUNDING RULES:',
            '1. ABSTENTION / TRAP PROTECTION: If the retrieved papers are genuinely unrelated to the research topic/question and provide no useful context, set abstained=true, provide a clear abstain_reason, and return empty comparison_rows, empty answer, empty claims, and empty followup_questions. NEVER fabricate paper IDs, metrics, or citations. However, if the user asks a normative, policy, or highly specific regional question (e.g., whether a specific practice should be abolished) and the retrieved papers study closely related exclusionary, discriminatory, or policy phenomena, synthesize that grounded evidence objectively and clearly note how the retrieved studies relate to the broader or adjacent phenomenon rather than abstaining unnecessarily.',
            `2. TYPED COMPARISON MATRIX: For every retrieved paper and every requested column, extract the exact reported value matching the column type, unit, and setting. For text columns (such as research_objective, methodology, key_finding, or key_takeaway), write a clear, concise 1-sentence summary strictly grounded in the abstract or body text—only use "${NOT_REPORTED}" if the paper genuinely provides no relevant information for that column. Whenever a value is reported, include a verbatim evidence sentence (at least 6 words) copied word-for-word from the paper body or abstract (never from TITLE or AUTHORS).`,
            '3. GROUNDED CLAIMS: Every claim in claims[] must cite an exact paper_id from the retrieved corpus and include a verbatim quote of AT LEAST 6 WORDS copied word-for-word from BODY_SECTIONS or BODY_ABSTRACT (NEVER quote TITLE or AUTHORS). Every number in the claim must match the quote.',
            '4. OPEN RESEARCH GAPS (followup_questions): Propose 3 to 5 single-part, non-compound research questions directly tied to explicit limitations, NOT_REPORTED cells, or methodological gaps in the retrieved papers. Each question must ask ONE thing only (no "and how/what", no multiple question marks).',
          ].join('\n'),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              abstained: { type: Type.BOOLEAN },
              abstain_reason: { type: Type.STRING },
              comparison_rows: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    paper_id: { type: Type.STRING },
                    entries: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          column_name: { type: Type.STRING },
                          value: { type: Type.STRING },
                          evidence: { type: Type.STRING },
                        },
                        required: ['column_name', 'value', 'evidence'],
                      },
                    },
                  },
                  required: ['paper_id', 'entries'],
                },
              },
              answer: { type: Type.STRING },
              claims: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    text: { type: Type.STRING },
                    paper_id: { type: Type.STRING },
                    quote: { type: Type.STRING },
                  },
                  required: ['text', 'paper_id', 'quote'],
                },
              },
              followup_questions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: [
              'abstained',
              'abstain_reason',
              'comparison_rows',
              'answer',
              'claims',
              'followup_questions',
            ],
          },
        },
        }),
      );

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        abstained?: boolean;
        abstain_reason?: string;
        comparison_rows?: RawComparisonRowPayload[];
        answer?: string;
        claims?: Array<{ text?: string; paper_id?: string; quote?: string }>;
        followup_questions?: string[];
      };

      if (parsed.abstained) {
        res.json({
          abstained: true,
          abstain_reason:
            parsed.abstain_reason?.trim() ||
            'The retrieved corpus does not contain sufficient evidence to answer this query.',
          comparison_rows: [],
          answer: '',
          claims: [],
          followup_questions: [],
        });
        return;
      }

      const papersById = new Map(papers.map((p) => [p.paper_id, p]));
      const cleanRows = sanitizeComparisonRows(
        parsed.comparison_rows,
        papers,
        comparisonColumns,
        sectionTexts
      );
      const cleanClaims = sanitizeClaims(parsed.claims, papersById, sectionTexts);
      const cleanFollowups = filterSinglePartQuestions(parsed.followup_questions ?? [], 5);

      res.json({
        abstained: false,
        abstain_reason: '',
        comparison_rows: cleanRows,
        answer: (parsed.answer ?? '').trim(),
        claims: cleanClaims,
        followup_questions: cleanFollowups,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to synthesize grounded survey.';
      console.error('[/api/gemini/survey] Error:', message);
      res.status(500).json({ error: message });
    }
  });

  /**
   * Grounded follow-up question endpoint for an already-loaded closed corpus.
   */
  app.post('/api/gemini/followup', async (req, res) => {
    try {
      const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
      const papers = (req.body?.papers ?? []) as PaperMetadata[];
      const sectionTexts = (req.body?.section_texts ?? {}) as Record<
        string,
        Record<string, string>
      >;

      if (!question) {
        res.status(400).json({ error: 'Follow-up question cannot be empty.' });
        return;
      }

      if (!Array.isArray(papers) || papers.length === 0) {
        res.json({
          abstained: true,
          abstain_reason:
            'No papers are currently loaded in the closed corpus. Run a topic search once retrieval is connected before asking grounded follow-up questions.',
          answer: '',
          claims: [],
          followup_questions: [],
        });
        return;
      }

      const ai = createGeminiClient();
      const corpusContext = buildCorpusContext(papers, sectionTexts);
      const validIds = papers.map((p) => p.paper_id);

      const response = await generateWithRetry(() =>
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: [
            `FOLLOW-UP QUESTION:\n${question}`,
            `LOADED CLOSED-CORPUS PAPERS (VALID PAPER_IDS: ${validIds.join(', ')}):\n\n${corpusContext}`,
          ].join('\n\n'),
          config: {
          systemInstruction: [
            'You are PaperPilot, a strictly grounded academic colleague answering follow-up questions over a closed corpus.',
            '1. If the loaded papers do not contain evidence to answer the question, set abstained=true with a concise abstain_reason and return empty answer and claims.',
            '2. Every claim in claims[] must reference a valid paper_id from the loaded papers and include a verbatim quote (>= 6 words) from BODY_SECTIONS or BODY_ABSTRACT (never title or author front matter).',
            '3. Propose 3 to 5 single-part, non-compound followup_questions targeting remaining gaps.',
          ].join('\n'),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              abstained: { type: Type.BOOLEAN },
              abstain_reason: { type: Type.STRING },
              answer: { type: Type.STRING },
              claims: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    text: { type: Type.STRING },
                    paper_id: { type: Type.STRING },
                    quote: { type: Type.STRING },
                  },
                  required: ['text', 'paper_id', 'quote'],
                },
              },
              followup_questions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['abstained', 'abstain_reason', 'answer', 'claims', 'followup_questions'],
          },
        },
        }),
      );

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        abstained?: boolean;
        abstain_reason?: string;
        answer?: string;
        claims?: Array<{ text?: string; paper_id?: string; quote?: string }>;
        followup_questions?: string[];
      };

      if (parsed.abstained) {
        res.json({
          abstained: true,
          abstain_reason:
            parsed.abstain_reason?.trim() ||
            'The loaded papers do not report evidence addressing this follow-up question.',
          answer: '',
          claims: [],
          followup_questions: [],
        });
        return;
      }

      const papersById = new Map(papers.map((p) => [p.paper_id, p]));
      const cleanClaims = sanitizeClaims(parsed.claims, papersById, sectionTexts);
      const cleanFollowups = filterSinglePartQuestions(parsed.followup_questions ?? [], 5);

      res.json({
        abstained: false,
        abstain_reason: '',
        answer: (parsed.answer ?? '').trim(),
        claims: cleanClaims,
        followup_questions: cleanFollowups,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to answer grounded follow-up question.';
      console.error('[/api/gemini/followup] Error:', message);
      res.status(500).json({ error: message });
    }
  });

  if (process.env.NODE_ENV === 'production') {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PaperPilot server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PaperPilot server:', err);
  process.exit(1);
});

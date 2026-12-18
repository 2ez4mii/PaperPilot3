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
   * Queries OpenAlex for modern peer-reviewed articles with full abstracts and
   * automatically falls back to Crossref when OpenAlex is rate-limited (429) or sparse.
   */
  app.get('/api/corpus/search', async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const k = Math.min(Math.max(Number(req.query.k) || 8, 1), 15);
    if (!query) {
      res.json({ source: 'none', papers: [] });
      return;
    }

    const mailto = 'paperpilot@example.com';
    const openAlexKey = process.env.OPENALEX_API_KEY?.trim();
    const perPage = Math.min(Math.max(k * 3, 18), 25);

    async function searchOpenAlex(filter: string): Promise<{ ok: boolean; status: number; works: OpenAlexRawWork[] }> {
      const keyParam = openAlexKey ? `&api_key=${encodeURIComponent(openAlexKey)}` : '';
      const url =
        `https://api.openalex.org/works?search=${encodeURIComponent(query)}` +
        `&filter=${encodeURIComponent(filter)}` +
        `&per-page=${perPage}&mailto=${encodeURIComponent(mailto)}${keyParam}`;
      const r = await fetch(url);
      if (!r.ok) return { ok: false, status: r.status, works: [] };
      const data = (await r.json()) as { results?: OpenAlexRawWork[] };
      return { ok: true, status: r.status, works: Array.isArray(data.results) ? data.results : [] };
    }

    async function searchCrossref(filter: string): Promise<NormalizedAcademicPaper[]> {
      const url =
        `https://api.crossref.org/works?query=${encodeURIComponent(query)}` +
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

    try {
      // 1. Try OpenAlex first (modern peer-reviewed articles with real abstracts)
      let papers: NormalizedAcademicPaper[] = [];
      let source = 'openalex';

      const primaryOa = await searchOpenAlex('has_abstract:true,type:article,publication_year:>1999');
      if (primaryOa.ok) {
        let works = primaryOa.works;
        let filtered = filterSubstantiveOpenAlexWorks(works, 45);
        if (filtered.length < Math.min(k, 3)) {
          const fallbackOa = await searchOpenAlex('has_abstract:true');
          if (fallbackOa.ok) {
            const seen = new Set(works.map((w) => normalizeOpenAlexId(w.id || '')));
            for (const w of fallbackOa.works) {
              const cid = normalizeOpenAlexId(w.id || '');
              if (cid && !seen.has(cid)) {
                seen.add(cid);
                works.push(w);
              }
            }
            filtered = filterSubstantiveOpenAlexWorks(works, 45);
          }
        }
        papers = filtered.map(({ work, abstractText }, idx) => ({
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
        }));
      }

      // 2. Seamless Crossref fallback if OpenAlex was rate-limited (429) or yielded too few substantive articles
      if (papers.length < Math.min(k, 3)) {
        source = 'crossref';
        const crPrimary = await searchCrossref(
          'has-abstract:true,from-pub-date:2000-01-01,type:journal-article'
        );
        let crFiltered = filterSubstantivePapers(crPrimary, 45);
        if (crFiltered.length < Math.min(k, 3)) {
          const crAny = await searchCrossref('has-abstract:true');
          crFiltered = filterSubstantivePapers([...crPrimary, ...crAny], 45);
        }
        if (crFiltered.length > papers.length) {
          papers = crFiltered;
        }
      }

      res.json({ source, papers: papers.slice(0, k * 2) });
    } catch (err) {
      console.error('Error in /api/corpus/search:', err);
      res.json({ source: 'error', papers: [] });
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
            '1. ABSTENTION / TRAP PROTECTION: If the retrieved papers contain NO relevant evidence addressing the research topic/question, set abstained=true, provide a clear abstain_reason, and return empty comparison_rows, empty answer, empty claims, and empty followup_questions. NEVER fabricate paper IDs, metrics, or citations.',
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

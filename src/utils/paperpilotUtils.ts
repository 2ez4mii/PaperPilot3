import type {
  CitationEdge,
  ComparisonColumn,
  ComparisonColumnType,
  ComparisonRow,
  PaperMetadata,
  SurveySession,
} from '../types/paperpilot';

export const NOT_REPORTED = 'NOT_REPORTED';
export const MIN_QUOTE_WORDS = 6;

export const DEFAULT_BLUEPRINT_COLUMNS: ComparisonColumn[] = [
  {
    name: 'research_objective',
    type: 'text',
    setting: 'Core Goal',
  },
  {
    name: 'methodology',
    type: 'text',
    setting: 'Approach / Study Design',
  },
  {
    name: 'key_finding',
    type: 'text',
    setting: 'Reported Result',
  },
  {
    name: 'key_takeaway',
    type: 'text',
    setting: 'Conclusion / Practical Takeaway',
  },
];

export function createEmptySurveySession(
  columns: ComparisonColumn[] = DEFAULT_BLUEPRINT_COLUMNS
): SurveySession {
  return {
    topic: '',
    abstained: false,
    papers: [],
    comparison_columns: columns.map((col) => ({
      ...col,
      allowed: col.allowed ? [...col.allowed] : undefined,
    })),
    comparison_rows: [],
    citation_edges: [],
    answer: '',
    claims: [],
    followup_questions: [],
  };
}

/**
 * Parses pipe-delimited custom comparison column lines:
 * `name | type | unit | setting | allowed1, allowed2`
 * Example: `attack_success_rate | numeric | percent | AdvBench`
 */
export function parseCustomColumnsSpec(raw: string): ComparisonColumn[] {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  const seen = new Set<string>();
  const parsed: ComparisonColumn[] = [];

  for (const line of lines) {
    const parts = line.split('|').map((part) => part.trim());
    const name = parts[0];
    if (!name) continue;

    const normalizedKey = name.toLowerCase();
    if (seen.has(normalizedKey)) continue;
    seen.add(normalizedKey);

    const rawType = (parts[1] || 'text').toLowerCase();
    const type: ComparisonColumnType =
      rawType === 'numeric' || rawType === 'enum' || rawType === 'text'
        ? rawType
        : 'text';

    const col: ComparisonColumn = { name, type };

    if (parts[2]) {
      col.unit = parts[2];
    }
    if (parts[3]) {
      col.setting = parts[3];
    }
    if (parts[4]) {
      const allowed = parts[4]
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      if (allowed.length > 0) {
        col.allowed = allowed;
      }
    }

    parsed.push(col);
  }

  return parsed;
}

export function serializeCustomColumnsSpec(columns: ComparisonColumn[]): string {
  return columns
    .map((col) => {
      const fields = [
        col.name,
        col.type,
        col.unit ?? '',
        col.setting ?? '',
        col.allowed && col.allowed.length > 0 ? col.allowed.join(', ') : '',
      ];
      while (fields.length > 2 && fields[fields.length - 1] === '') {
        fields.pop();
      }
      return fields.join(' | ');
    })
    .join('\n');
}

export function formatColumnHeader(col: ComparisonColumn): {
  title: string;
  meta: string;
} {
  const metaParts: string[] = [];
  if (col.unit) metaParts.push(col.unit);
  if (col.setting) metaParts.push(col.setting);
  const meta = metaParts.length > 0 ? metaParts.join(' | ') : col.type;
  return { title: col.name, meta };
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function countWords(text: string): number {
  const normalized = normalizeWhitespace(text);
  if (!normalized) return 0;
  return normalized.split(' ').filter(Boolean).length;
}

/**
 * Verifies a quote meets PaperPilot-Bench grounding constraints:
 * 1. At least 6 words verbatim.
 * 2. Never copied from paper title or author front matter.
 * 3. When body texts are supplied, appears verbatim (whitespace-normalized) in body text.
 */
export function validateQuoteGrounding(
  quote: string,
  paper: PaperMetadata,
  bodyTexts?: string[]
): boolean {
  const cleanQuote = normalizeWhitespace(quote);
  if (countWords(cleanQuote) < MIN_QUOTE_WORDS) {
    return false;
  }

  const lowerQuote = cleanQuote.toLowerCase();
  const frontMatter = normalizeWhitespace(
    `${paper.title} ${paper.authors.join(' ')}`
  ).toLowerCase();

  if (frontMatter.includes(lowerQuote) || lowerQuote.includes(normalizeWhitespace(paper.title).toLowerCase())) {
    if (normalizeWhitespace(paper.title).length > 0 && frontMatter.includes(lowerQuote)) {
      return false;
    }
  }

  if (bodyTexts && bodyTexts.length > 0) {
    const hasMatch = bodyTexts.some((sectionText) => {
      const normalizedBody = normalizeWhitespace(sectionText).toLowerCase();
      return normalizedBody.includes(lowerQuote);
    });
    return hasMatch;
  }

  return true;
}

export function validateComparisonRow(
  row: ComparisonRow,
  columns: ComparisonColumn[]
): ComparisonRow {
  const cells: Record<string, string | number> = {};
  const evidence: Record<string, string> = {};

  for (const col of columns) {
    const rawVal = row.cells?.[col.name];
    const rawEvidence = normalizeWhitespace(String(row.evidence?.[col.name] ?? ''));

    if (
      rawVal === undefined ||
      rawVal === null ||
      (typeof rawVal === 'string' && normalizeWhitespace(rawVal) === '') ||
      String(rawVal).trim().toUpperCase() === NOT_REPORTED
    ) {
      cells[col.name] = NOT_REPORTED;
      evidence[col.name] = '';
      continue;
    }

    if (col.type === 'numeric') {
      if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
        cells[col.name] = rawVal;
        evidence[col.name] = rawEvidence;
      } else {
        const cleaned = String(rawVal).replace(/[%$,\s]/g, '');
        const parsedNum = Number(cleaned);
        if (cleaned.length > 0 && Number.isFinite(parsedNum)) {
          cells[col.name] = parsedNum;
          evidence[col.name] = rawEvidence;
        } else {
          cells[col.name] = NOT_REPORTED;
          evidence[col.name] = '';
        }
      }
      continue;
    }

    if (col.type === 'enum') {
      const strVal = normalizeWhitespace(String(rawVal));
      if (col.allowed && col.allowed.length > 0) {
        const matched = col.allowed.find(
          (allowed) => allowed.toLowerCase() === strVal.toLowerCase()
        );
        if (matched) {
          cells[col.name] = matched;
          evidence[col.name] = rawEvidence;
        } else {
          cells[col.name] = NOT_REPORTED;
          evidence[col.name] = '';
        }
      } else {
        cells[col.name] = strVal;
        evidence[col.name] = rawEvidence;
      }
      continue;
    }

    cells[col.name] = normalizeWhitespace(String(rawVal));
    evidence[col.name] = rawEvidence;
  }

  return {
    paper_id: row.paper_id,
    cells,
    evidence,
  };
}

const COMPOUND_QUESTION_PATTERN =
  /\b(and\s+(?:how|what|why|when|where|which|whether|does|do|can|is|are)|as well as|furthermore|moreover)\b|;/i;

/**
 * Enforces single-part, non-compound follow-up questions.
 */
export function isSinglePartQuestion(question: string): boolean {
  const cleaned = normalizeWhitespace(question);
  if (cleaned.length < 12) return false;
  const questionMarks = (cleaned.match(/\?/g) ?? []).length;
  if (questionMarks > 1) return false;
  if (COMPOUND_QUESTION_PATTERN.test(cleaned)) return false;
  return true;
}

export function filterSinglePartQuestions(
  questions: string[],
  maxCount = 5
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of questions) {
    const cleaned = normalizeWhitespace(raw);
    if (!isSinglePartQuestion(cleaned)) continue;
    const withMark = cleaned.endsWith('?') ? cleaned : `${cleaned}?`;
    const key = withMark.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(withMark);
    if (result.length >= maxCount) break;
  }

  return result;
}

/**
 * Retains only verified in-corpus directed citation edges `[citing, cited]`,
 * removing self-loops, duplicates, and out-of-corpus paper IDs.
 */
export function extractInCorpusCitationEdges(
  edges: CitationEdge[],
  validIds: Set<string>
): CitationEdge[] {
  const seen = new Set<string>();
  const filtered: CitationEdge[] = [];

  for (const [citing, cited] of edges) {
    if (!citing || !cited || citing === cited) continue;
    if (!validIds.has(citing) || !validIds.has(cited)) continue;
    const key = `${citing}->${cited}`;
    if (seen.has(key)) continue;
    seen.add(key);
    filtered.push([citing, cited]);
  }

  return filtered;
}

export interface GraphNodePosition {
  paper: PaperMetadata;
  x: number;
  y: number;
  radius: number;
  inDegree: number;
  outDegree: number;
}

export interface DirectedGraphLayout {
  nodes: GraphNodePosition[];
  edges: Array<{
    citing: string;
    cited: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  }>;
}

export function computeDirectedGraphLayout(
  papers: PaperMetadata[],
  edges: CitationEdge[],
  width: number,
  height: number
): DirectedGraphLayout {
  if (papers.length === 0) {
    return { nodes: [], edges: [] };
  }

  const inDegreeMap = new Map<string, number>();
  const outDegreeMap = new Map<string, number>();
  for (const p of papers) {
    inDegreeMap.set(p.paper_id, 0);
    outDegreeMap.set(p.paper_id, 0);
  }

  const validIds = new Set(papers.map((p) => p.paper_id));
  const cleanEdges = extractInCorpusCitationEdges(edges, validIds);
  for (const [citing, cited] of cleanEdges) {
    outDegreeMap.set(citing, (outDegreeMap.get(citing) ?? 0) + 1);
    inDegreeMap.set(cited, (inDegreeMap.get(cited) ?? 0) + 1);
  }

  // Sort chronologically (oldest top/left, newest bottom/right) for intuitive citation flow
  const sorted = [...papers].sort((a, b) => {
    if (a.year !== b.year) return a.year - b.year;
    return a.paper_id.localeCompare(b.paper_id);
  });

  const cx = width / 2;
  const cy = height / 2;
  const rx = Math.max(110, width * 0.34);
  const ry = Math.max(90, height * 0.32);

  const nodeMap = new Map<string, GraphNodePosition>();
  const nodes: GraphNodePosition[] = sorted.map((paper, idx) => {
    const angle =
      sorted.length === 1
        ? 0
        : -Math.PI / 2 + (2 * Math.PI * idx) / sorted.length;
    const x = sorted.length === 1 ? cx : Math.round(cx + rx * Math.cos(angle));
    const y = sorted.length === 1 ? cy : Math.round(cy + ry * Math.sin(angle));
    const inDegree = inDegreeMap.get(paper.paper_id) ?? 0;
    const outDegree = outDegreeMap.get(paper.paper_id) ?? 0;
    const radius = Math.min(34, 20 + inDegree * 4);

    const pos: GraphNodePosition = {
      paper,
      x,
      y,
      radius,
      inDegree,
      outDegree,
    };
    nodeMap.set(paper.paper_id, pos);
    return pos;
  });

  const positionedEdges = cleanEdges
    .map(([citing, cited]) => {
      const from = nodeMap.get(citing);
      const to = nodeMap.get(cited);
      if (!from || !to) return null;

      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;

      return {
        citing,
        cited,
        x1: from.x + ux * (from.radius + 4),
        y1: from.y + uy * (from.radius + 4),
        x2: to.x - ux * (to.radius + 10),
        y2: to.y - uy * (to.radius + 10),
      };
    })
    .filter((edge): edge is NonNullable<typeof edge> => edge !== null);

  return { nodes, edges: positionedEdges };
}

function escapeMarkdownCell(value: string | number): string {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function exportSurveyMarkdown(session: SurveySession): string {
  const lines: string[] = [];
  const heading = session.topic
    ? `# PaperPilot Literature Survey: ${session.topic}`
    : '# PaperPilot Literature Survey';

  lines.push(heading);
  lines.push('');

  if (session.abstained) {
    lines.push('## Corpus Abstention Notice');
    lines.push('');
    lines.push(
      `> **Abstained:** ${session.abstain_reason || 'No relevant evidence was found in the active closed corpus for this query.'}`
    );
    lines.push('');
  }

  lines.push('## Typed Comparison Matrix');
  lines.push('');

  const footnotes: Array<{ index: number; paperId: string; column: string; quote: string }> = [];

  if (session.comparison_rows.length === 0) {
    lines.push('_No comparison rows populated._');
    lines.push('');
  } else {
    const paperLookup = new Map(session.papers.map((p) => [p.paper_id, p]));
    const headers = [
      'Paper ID & Title',
      ...session.comparison_columns.map((col) => {
        const { title, meta } = formatColumnHeader(col);
        return `${title} (${meta})`;
      }),
    ];

    lines.push(`| ${headers.map(escapeMarkdownCell).join(' | ')} |`);
    lines.push(`| ${headers.map(() => '---').join(' | ')} |`);

    for (const row of session.comparison_rows) {
      const meta = paperLookup.get(row.paper_id);
      const paperLabel = meta
        ? `\`${row.paper_id}\` ${meta.title} (${meta.year})`
        : `\`${row.paper_id}\``;

      const rowCells = [
        escapeMarkdownCell(paperLabel),
        ...session.comparison_columns.map((col) => {
          const val = row.cells[col.name] ?? NOT_REPORTED;
          const ev = row.evidence[col.name];
          if (ev && val !== NOT_REPORTED) {
            const idx = footnotes.length + 1;
            footnotes.push({
              index: idx,
              paperId: row.paper_id,
              column: col.name,
              quote: ev,
            });
            return `${escapeMarkdownCell(val)}[^${idx}]`;
          }
          return escapeMarkdownCell(val);
        }),
      ];
      lines.push(`| ${rowCells.join(' | ')} |`);
    }
    lines.push('');
  }

  lines.push('## Citation Network Edges');
  lines.push('');
  if (session.citation_edges.length === 0) {
    lines.push('_No in-corpus citation edges recorded._');
  } else {
    for (const [citing, cited] of session.citation_edges) {
      lines.push(`- \`${citing}\` -> \`${cited}\``);
    }
  }
  lines.push('');

  lines.push('## Grounded Synthesis & Claims');
  lines.push('');
  if (session.answer) {
    lines.push(session.answer);
    lines.push('');
  }
  if (session.claims.length > 0) {
    for (const claim of session.claims) {
      lines.push(`- ${claim.text} [\`${claim.paper_id}\`]`);
      lines.push(`  > "${claim.quote}"`);
    }
  } else if (!session.answer) {
    lines.push('_No grounded claims generated._');
  }
  lines.push('');

  lines.push('## Open Research Gaps');
  lines.push('');
  if (session.followup_questions.length === 0) {
    lines.push('_No follow-up research gaps identified._');
  } else {
    for (const q of session.followup_questions) {
      lines.push(`- ${q}`);
    }
  }

  if (footnotes.length > 0) {
    lines.push('');
    lines.push('## Verbatim Evidence Footnotes');
    lines.push('');
    for (const fn of footnotes) {
      lines.push(`[^${fn.index}]: \`${fn.paperId}\` (${fn.column}): "${fn.quote}"`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function exportSurveyJson(session: SurveySession): string {
  return JSON.stringify(session, null, 2);
}

export function formatAuthorsShort(authors: string[]): string {
  if (authors.length === 0) return 'Unknown authors';
  if (authors.length === 1) return authors[0];
  if (authors.length === 2) return `${authors[0]} & ${authors[1]}`;
  return `${authors[0]} et al.`;
}

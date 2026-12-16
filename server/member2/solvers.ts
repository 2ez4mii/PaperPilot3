/**
 * Member 2: solvers for comparison_table, grounded_claims and followup_questions.
 *
 * Each solver runs the Gemini tool loop over the bench corpus, then checks the answer
 * deterministically before it leaves the agent:
 *   - only paper IDs the tools returned (or the task gave) survive;
 *   - quotes must be found in text the tools returned, or are snapped to the corpus
 *     sentence they paraphrase; claims whose numbers aren't in the quote are dropped;
 *   - table cells are coerced to the column type (plain numbers, allowed enum values);
 *   - follow-up questions are limited to 3-5, preferring single-part questions.
 *
 * Output matches paperpilot-bench/tasks/schemas/*.json.
 */

import type { ComparisonColumn } from '../../src/types/paperpilot';
import { NOT_REPORTED, isSinglePartQuestion } from '../../src/utils/paperpilotUtils';
import { runToolLoop, type LoopResult } from './agentLoop';
import { EvidenceStore, MIN_QUOTE_WORDS, countWords, normalizeForMatch, numberAsWritten, numbersBacked } from './grounding';
import type { AgentModel } from './model';
import {
  COMPARISON_TABLE_SCHEMA,
  FINAL_INSTRUCTION,
  FOLLOWUP_QUESTIONS_SCHEMA,
  GROUNDED_CLAIMS_SCHEMA,
  SYSTEM_PROMPT,
  comparisonTablePrompt,
  followupQuestionsPrompt,
  groundedClaimsPrompt,
} from './prompts';
import { BenchToolsClient } from './toolsClient';

export const MEMBER2_TASK_TYPES = ['comparison_table', 'grounded_claims', 'followup_questions'] as const;
export type Member2TaskType = (typeof MEMBER2_TASK_TYPES)[number];

export const MAX_CLAIMS = 10;
export const MAX_QUESTIONS = 5;
const MAX_CHOSEN_ROWS = 6;

export interface BenchTask {
  id: string;
  type: string;
  input: Record<string, unknown>;
}

export interface SolveResult {
  abstain: boolean;
  output: Record<string, unknown>;
  trace: Record<string, unknown>;
}

export interface SolveDeps {
  model: AgentModel;
  /** null means no local limit (the console may still enforce its own). */
  maxToolCalls: number | null;
  fetchImpl?: ConstructorParameters<typeof BenchToolsClient>[3];
}

export function isMember2Task(task: BenchTask): boolean {
  return (MEMBER2_TASK_TYPES as readonly string[]).includes(task.type);
}

function abstain(reason: string, trace: Record<string, unknown>): SolveResult {
  return { abstain: true, output: { reason }, trace };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v).trim();
}

function baseTrace(model: AgentModel, tools: BenchToolsClient, loop: LoopResult): Record<string, unknown> {
  return {
    agent: 'paperpilot-member2',
    model: model.name,
    steps: tools.calls,
    model_turns: loop.modelTurns,
    input_tokens: loop.inputTokens,
    output_tokens: loop.outputTokens,
    parse_error: loop.parseError,
    tool_log: tools.log.map(
      (c) => `${c.name}(${JSON.stringify(c.args)})${c.ok ? '' : ' -> error'}${c.cached ? ' (cached)' : ''}`,
    ),
  };
}

// ---------------------------------------------------------------- comparison_table

const NOT_REPORTED_ALIASES = new Set(['', 'not_reported', 'not reported', 'n/a', 'na', 'none', 'null', '-', 'unknown']);

function normEnum(s: string): string {
  return normalizeForMatch(s).replace(/[^a-z0-9]+/g, ' ').trim();
}

export function coerceCell(col: ComparisonColumn, raw: unknown): string {
  const value = str(raw);
  if (NOT_REPORTED_ALIASES.has(value.toLowerCase())) return NOT_REPORTED;

  if (col.type === 'numeric') {
    const n = numberAsWritten(value);
    return n === null ? NOT_REPORTED : n;
  }
  if (col.type === 'enum' && col.allowed?.length) {
    const v = normEnum(value);
    const exact = col.allowed.find((a) => normEnum(a) === v);
    if (exact) return exact;
    const partial = col.allowed.filter((a) => v.includes(normEnum(a)) || normEnum(a).includes(v));
    return partial.length === 1 ? partial[0] : NOT_REPORTED;
  }
  return value.replace(/\s+/g, ' ');
}

export function finalizeComparisonTable(
  input: { paper_ids: string[] | null; columns: ComparisonColumn[] },
  final: Record<string, unknown> | null,
  store: EvidenceStore,
): { output: Record<string, unknown>; stats: Record<string, number> } {
  const stats = { evidence_verified: 0, evidence_snapped: 0, evidence_unverified: 0, rows_dropped_unknown_id: 0 };
  const rawRows = Array.isArray(final?.rows) ? (final!.rows as Array<Record<string, unknown>>) : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of rawRows) {
    const id = str(r?.paper_id);
    if (!id) continue;
    if (!input.paper_ids?.length && !store.knownIds.has(id)) {
      stats.rows_dropped_unknown_id += 1;
      continue;
    }
    if (!byId.has(id)) byId.set(id, r);
  }

  const ids = input.paper_ids?.length ? input.paper_ids : [...byId.keys()].slice(0, MAX_CHOSEN_ROWS);
  const rows = ids.map((paperId) => {
    const raw = byId.get(paperId);
    const entries = Array.isArray(raw?.cells) ? (raw!.cells as Array<Record<string, unknown>>) : [];
    const cells: Record<string, string> = {};
    const evidence: Record<string, string> = {};
    for (const col of input.columns) {
      const entry = entries.find((e) => str(e?.column) === col.name);
      const value = coerceCell(col, entry?.value);
      cells[col.name] = value;
      const ev = str(entry?.evidence);
      if (value === NOT_REPORTED || !ev) continue;
      const g = store.ground(paperId, ev, { requiredNumbers: col.type === 'numeric' ? [value] : [] });
      if (g.ok) {
        evidence[col.name] = g.quote;
        if (g.snapped) stats.evidence_snapped += 1;
        else stats.evidence_verified += 1;
      } else {
        // Keep the value (it may come from a table the PDF text mangled) but not the evidence:
        // unverifiable evidence earns nothing from the scorer, and in live runs it was often
        // a paper title.
        stats.evidence_unverified += 1;
      }
    }
    return { paper_id: paperId, cells, evidence };
  });
  return { output: { rows }, stats };
}

// ---------------------------------------------------------------- grounded_claims

export function finalizeGroundedClaims(
  final: Record<string, unknown> | null,
  store: EvidenceStore,
): {
  claims: Array<{ text: string; paper_id: string; quote: string }>;
  answer: string;
  stats: Record<string, number>;
  /** Why each dropped claim was dropped, for reading the trace (quote shortened). */
  rejected: Array<{ paper_id: string; reason: string; quote: string }>;
} {
  const stats: Record<string, number> = {
    claims_in: 0, kept: 0, snapped: 0, unknown_id: 0, quote_not_found: 0, unbacked_number: 0, duplicate: 0,
  };
  const rawClaims = Array.isArray(final?.claims) ? (final!.claims as Array<Record<string, unknown>>) : [];
  const seen = new Set<string>();
  const claims: Array<{ text: string; paper_id: string; quote: string }> = [];
  const rejected: Array<{ paper_id: string; reason: string; quote: string }> = [];
  const reject = (paperId: string, reason: string, quote: string) =>
    rejected.push({ paper_id: paperId, reason, quote: quote.slice(0, 200) });

  for (const c of rawClaims) {
    stats.claims_in += 1;
    const text = str(c?.text);
    const paperId = str(c?.paper_id);
    const quote = str(c?.quote);
    if (!text || !paperId || !quote) {
      stats.quote_not_found += 1;
      reject(paperId, 'missing text, paper_id or quote', quote);
      continue;
    }
    if (!store.knownIds.has(paperId)) {
      stats.unknown_id += 1;
      reject(paperId, 'paper ID never returned by a tool', quote);
      continue;
    }
    const g = store.ground(paperId, quote);
    if (!g.ok || countWords(g.quote) < MIN_QUOTE_WORDS) {
      stats.quote_not_found += 1;
      reject(paperId, g.ok ? 'quote under 6 words' : `quote ${g.reason}`, quote);
      continue;
    }
    if (!numbersBacked(text, g.quote)) {
      stats.unbacked_number += 1;
      reject(paperId, 'claim has a number the quote lacks', quote);
      continue;
    }
    const key = `${paperId}|${normalizeForMatch(g.quote)}`;
    if (seen.has(key)) {
      stats.duplicate += 1;
      continue;
    }
    seen.add(key);
    if (g.snapped) stats.snapped += 1;
    claims.push({ text, paper_id: paperId, quote: g.quote });
    if (claims.length >= MAX_CLAIMS) break;
  }
  stats.kept = claims.length;
  return { claims, answer: str(final?.answer), stats, rejected };
}

// ---------------------------------------------------------------- followup_questions

export function finalizeFollowupQuestions(final: Record<string, unknown> | null): {
  questions: string[];
  stats: Record<string, number>;
} {
  const raw = Array.isArray(final?.questions) ? (final!.questions as unknown[]) : [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const q of raw) {
    let s = str(q).replace(/\s+/g, ' ').replace(/^\d+[.)]\s*/, '');
    if (s.length < 12) continue;
    if (!s.endsWith('?')) s = `${s}?`;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(s);
  }
  const single = cleaned.filter(isSinglePartQuestion);
  const compound = cleaned.filter((q) => !isSinglePartQuestion(q));
  // The rubric caps compound questions rather than zeroing them, so use them only to reach 3.
  const questions = [...single, ...compound.slice(0, Math.max(0, 3 - single.length))].slice(0, MAX_QUESTIONS);
  return {
    questions,
    stats: {
      questions_in: raw.length,
      single_part: single.length,
      compound_used: questions.filter((q) => !isSinglePartQuestion(q)).length,
    },
  };
}

// ---------------------------------------------------------------- dispatch

export async function solveMember2Task(task: BenchTask, toolsUrl: string, deps: SolveDeps): Promise<SolveResult> {
  if (!isMember2Task(task)) throw new Error(`task type ${task.type} is not a Member 2 task`);

  const store = new EvidenceStore();
  const tools = new BenchToolsClient(toolsUrl, store, deps.maxToolCalls, deps.fetchImpl);
  const input = task.input ?? {};
  const givenIds = Array.isArray(input.paper_ids) ? (input.paper_ids as unknown[]).map(str).filter(Boolean) : [];
  for (const id of givenIds) store.addKnownId(id);

  // When the task names its papers, list their sections up front (in code, not by the model).
  // In the first real-corpus run the model spent the whole budget on metadata and searches
  // and never reached read(); with the section names in the prompt it can read at once.
  const sections: Record<string, string[]> = {};
  if (task.type !== 'grounded_claims') {
    for (const id of givenIds) {
      const r = await tools.call('list_sections', { paper_id: id });
      if (!r.ok) continue;
      try {
        const parsed = JSON.parse(r.text);
        if (Array.isArray(parsed)) sections[id] = parsed.map(String);
      } catch {
        /* leave this paper out; the model can still call list_sections */
      }
    }
  }
  const budgetLeft = tools.budgetLeft;

  let userPrompt: string;
  let schema: unknown;
  if (task.type === 'comparison_table') {
    userPrompt = comparisonTablePrompt(
      {
        topic: str(input.topic),
        paper_ids: givenIds.length ? givenIds : null,
        columns: (input.columns ?? []) as ComparisonColumn[],
        sections,
      },
      budgetLeft,
    );
    schema = COMPARISON_TABLE_SCHEMA;
  } else if (task.type === 'grounded_claims') {
    userPrompt = groundedClaimsPrompt({ question: str(input.question) }, budgetLeft);
    schema = GROUNDED_CLAIMS_SCHEMA;
  } else {
    userPrompt = followupQuestionsPrompt({ topic: str(input.topic), paper_ids: givenIds, sections }, budgetLeft);
    schema = FOLLOWUP_QUESTIONS_SCHEMA;
  }

  const loop = await runToolLoop({
    model: deps.model,
    tools,
    system: SYSTEM_PROMPT,
    userPrompt,
    finalInstruction: FINAL_INSTRUCTION,
    finalSchema: schema,
  });
  const trace = baseTrace(deps.model, tools, loop);
  const final = loop.final;
  const modelReason = str(final?.reason) || 'The library does not contain evidence for this task.';

  if (final === null) return abstain('The agent produced no parseable answer.', trace);

  if (task.type === 'comparison_table') {
    if (final.abstain === true && !givenIds.length) return abstain(modelReason, trace);
    const { output, stats } = finalizeComparisonTable(
      { paper_ids: givenIds.length ? givenIds : null, columns: (input.columns ?? []) as ComparisonColumn[] },
      final,
      store,
    );
    return { abstain: false, output, trace: { ...trace, checks: stats } };
  }

  if (task.type === 'grounded_claims') {
    if (final.abstain === true) return abstain(modelReason, trace);
    const { claims, answer, stats, rejected } = finalizeGroundedClaims(final, store);
    const claimTrace = { ...trace, checks: stats, rejected_claims: rejected };
    if (claims.length === 0) {
      return abstain('No claim could be tied to a verbatim quote from the library.', claimTrace);
    }
    return { abstain: false, output: { answer, claims }, trace: claimTrace };
  }

  const { questions, stats } = finalizeFollowupQuestions(final);
  if (final.abstain === true && questions.length === 0) return abstain(modelReason, trace);
  return { abstain: false, output: { questions }, trace: { ...trace, checks: stats } };
}

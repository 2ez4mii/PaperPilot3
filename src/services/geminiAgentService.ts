/**
 * Member 2 Owner: Gemini Grounded Extraction & Synthesis Agent Service
 *
 * Communicates with the server-side Gemini 3.5 Flash-Lite endpoints (`/api/gemini/survey`
 * and `/api/gemini/followup`) to enforce strict PaperPilot-Bench grounding:
 *   1. Typed comparison matrix cells with "NOT_REPORTED" fallback + verbatim evidence.
 *   2. Verbatim-grounded claims (>= 6 words from body text, valid corpus paper_id).
 *   3. 3–5 single-part, non-compound follow-up research gap questions.
 *   4. Automatic abstention (`abstained: true`) when no corpus evidence exists.
 */

import type {
  CitationEdge,
  ComparisonColumn,
  ComparisonRow,
  GroundedClaim,
  PaperMetadata,
  SurveySession,
} from '../types/paperpilot';
import { extractInCorpusCitationEdges } from '../utils/paperpilotUtils';

export interface SurveySynthesisParams {
  topic: string;
  papers: PaperMetadata[];
  section_texts: Record<string, Record<string, string>>;
  citation_edges: CitationEdge[];
  comparison_columns: ComparisonColumn[];
}

interface ServerSurveyResponse {
  abstained: boolean;
  abstain_reason?: string;
  comparison_rows: ComparisonRow[];
  answer: string;
  claims: GroundedClaim[];
  followup_questions: string[];
  error?: string;
}

export interface FollowUpResult {
  abstained: boolean;
  abstain_reason?: string;
  answer: string;
  claims: GroundedClaim[];
  followup_questions: string[];
}

export async function runGroundedSurveySynthesis(
  params: SurveySynthesisParams
): Promise<SurveySession> {
  const { topic, papers, section_texts, citation_edges, comparison_columns } = params;
  const cleanTopic = topic.trim();

  // Strict trap protection: if closed-corpus retrieval returns zero papers,
  // abstain deterministically without fabricating any claims, rows, or paper IDs.
  if (papers.length === 0) {
    return {
      topic: cleanTopic,
      abstained: true,
      abstain_reason: `No relevant papers were found in the active closed corpus for "${cleanTopic}". PaperPilot abstained so that zero ungrounded claims, metrics, or paper IDs are generated.`,
      papers: [],
      comparison_columns,
      comparison_rows: [],
      citation_edges: [],
      answer: '',
      claims: [],
      followup_questions: [],
    };
  }

  const response = await fetch('/api/gemini/survey', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic: cleanTopic,
      papers,
      section_texts,
      comparison_columns,
    }),
  });

  const payload = (await response.json()) as ServerSurveyResponse;
  if (!response.ok) {
    throw new Error(payload.error || 'Failed to run grounded survey synthesis.');
  }

  const validIds = new Set(papers.map((p) => p.paper_id));
  const verifiedEdges = extractInCorpusCitationEdges(citation_edges, validIds);

  if (payload.abstained) {
    return {
      topic: cleanTopic,
      abstained: true,
      abstain_reason:
        payload.abstain_reason ||
        'The retrieved corpus lacks direct evidence for this research topic. Abstaining to prevent unsupported citations.',
      papers,
      comparison_columns,
      comparison_rows: [],
      citation_edges: verifiedEdges,
      answer: '',
      claims: [],
      followup_questions: [],
    };
  }

  return {
    topic: cleanTopic,
    abstained: false,
    papers,
    comparison_columns,
    comparison_rows: payload.comparison_rows ?? [],
    citation_edges: verifiedEdges,
    answer: payload.answer ?? '',
    claims: payload.claims ?? [],
    followup_questions: payload.followup_questions ?? [],
  };
}

export async function askGroundedFollowUp(params: {
  question: string;
  session: SurveySession;
  section_texts: Record<string, Record<string, string>>;
}): Promise<FollowUpResult> {
  const { question, session, section_texts } = params;
  const cleanQuestion = question.trim();

  if (session.papers.length === 0) {
    return {
      abstained: true,
      abstain_reason:
        'No papers are currently loaded in the closed corpus. Retrieve papers before submitting grounded follow-up queries.',
      answer: '',
      claims: [],
      followup_questions: [],
    };
  }

  const response = await fetch('/api/gemini/followup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: cleanQuestion,
      papers: session.papers,
      section_texts,
    }),
  });

  const payload = (await response.json()) as FollowUpResult & { error?: string };
  if (!response.ok) {
    throw new Error(payload.error || 'Failed to answer grounded follow-up question.');
  }

  return {
    abstained: Boolean(payload.abstained),
    abstain_reason: payload.abstain_reason,
    answer: payload.answer ?? '',
    claims: payload.claims ?? [],
    followup_questions: payload.followup_questions ?? [],
  };
}

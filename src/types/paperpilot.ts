/**
 * PaperPilot-Bench Core Data Contracts
 * Shared strictly across Member 1 (corpusService), Member 2 (geminiAgentService),
 * and Member 3 (App & UI components).
 */

export interface PaperMetadata {
  paper_id: string;
  title: string;
  authors: string[];
  year: number;
  abstract: string;
  sections: string[];
}

export type ComparisonColumnType = 'numeric' | 'enum' | 'text';

export interface ComparisonColumn {
  name: string;
  type: ComparisonColumnType;
  unit?: string;
  setting?: string;
  allowed?: string[];
}

export interface ComparisonRow {
  paper_id: string;
  cells: Record<string, string | number>;
  evidence: Record<string, string>;
}

/** Directed citation edge: [citing_paper_id, cited_paper_id] */
export type CitationEdge = [string, string];

export interface GroundedClaim {
  text: string;
  paper_id: string;
  /** Verbatim quote >= 6 words from body text (never title or front matter). */
  quote: string;
}

export interface SurveySession {
  topic: string;
  abstained: boolean;
  abstain_reason?: string;
  papers: PaperMetadata[];
  comparison_columns: ComparisonColumn[];
  comparison_rows: ComparisonRow[];
  citation_edges: CitationEdge[];
  answer: string;
  claims: GroundedClaim[];
  followup_questions: string[];
}

export interface CorpusSearchHit {
  paper_id: string;
  score: number;
  snippet?: string;
}

export interface CorpusRetrievalBundle {
  ranked_ids: string[];
  papers: PaperMetadata[];
  /** Map of paper_id -> section_name -> section_text */
  section_texts: Record<string, Record<string, string>>;
  citation_edges: CitationEdge[];
}

export type WorkspaceTab = 'table' | 'graph' | 'literature';

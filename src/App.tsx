import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  GitBranch,
  Table2,
  X,
} from 'lucide-react';
import type { SurveySession, WorkspaceTab } from './types/paperpilot';
import {
  DEFAULT_BLUEPRINT_COLUMNS,
  createEmptySurveySession,
  exportSurveyJson,
  exportSurveyMarkdown,
  parseCustomColumnsSpec,
  serializeCustomColumnsSpec,
} from './utils/paperpilotUtils';
import {
  createOpenAlexBackend,
  readPaperSection,
  retrieveCorpusForTopic,
} from './services/corpusService';
import {
  askGroundedFollowUp,
  runGroundedSurveySynthesis,
} from './services/geminiAgentService';
import { HeaderBar } from './components/HeaderBar';
import { SearchToolbar } from './components/SearchToolbar';
import { ComparisonTable } from './components/ComparisonTable';
import { CitationGraph } from './components/CitationGraph';
import { LiteratureExplorer } from './components/LiteratureExplorer';
import { ColleagueChat } from './components/ColleagueChat';

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export default function App() {
  const [query, setQuery] = useState('');
  const [customColumnsSpec, setCustomColumnsSpec] = useState(() =>
    serializeCustomColumnsSpec(DEFAULT_BLUEPRINT_COLUMNS)
  );
  const [session, setSession] = useState<SurveySession>(() =>
    createEmptySurveySession(DEFAULT_BLUEPRINT_COLUMNS)
  );
  const [sectionTexts, setSectionTexts] = useState<
    Record<string, Record<string, string>>
  >({});
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('table');
  const [selectedPaperId, setSelectedPaperId] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [isFollowUpLoading, setIsFollowUpLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeColumns = useMemo(() => {
    const parsed = parseCustomColumnsSpec(customColumnsSpec);
    return parsed.length > 0 ? parsed : DEFAULT_BLUEPRINT_COLUMNS;
  }, [customColumnsSpec]);

  const effectiveSession: SurveySession = useMemo(
    () => ({
      ...session,
      comparison_columns: activeColumns,
    }),
    [session, activeColumns]
  );

  const handleResetDefaultColumns = () => {
    setCustomColumnsSpec(serializeCustomColumnsSpec(DEFAULT_BLUEPRINT_COLUMNS));
  };

  const handleRunSurvey = async (topic: string) => {
    const cleanTopic = topic.trim();
    if (!cleanTopic) return;

    setQuery(cleanTopic);
    setErrorMessage(null);
    setIsSearching(true);
    setSelectedPaperId(null);

    try {
      const bundle = await retrieveCorpusForTopic(cleanTopic, 6, createOpenAlexBackend());
      setSectionTexts(bundle.section_texts);

      const nextSession = await runGroundedSurveySynthesis({
        topic: cleanTopic,
        papers: bundle.papers,
        section_texts: bundle.section_texts,
        citation_edges: bundle.citation_edges,
        comparison_columns: activeColumns,
      });

      setSession(nextSession);
      if (nextSession.papers.length > 0) {
        setSelectedPaperId(nextSession.papers[0].paper_id);
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'An error occurred while running the grounded survey.';
      setErrorMessage(msg);
    } finally {
      setIsSearching(false);
    }
  };

  const handleAskFollowUp = async (question: string) => {
    const cleanQuestion = question.trim();
    if (!cleanQuestion) return;

    setErrorMessage(null);
    setIsFollowUpLoading(true);
    try {
      const result = await askGroundedFollowUp({
        question: cleanQuestion,
        session: effectiveSession,
        section_texts: sectionTexts,
      });

      setSession((prev) => ({
        ...prev,
        abstained: result.abstained,
        abstain_reason: result.abstain_reason,
        answer: result.answer,
        claims: result.claims,
        followup_questions:
          result.followup_questions.length > 0
            ? result.followup_questions
            : prev.followup_questions,
      }));
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to answer grounded follow-up question.';
      setErrorMessage(msg);
    } finally {
      setIsFollowUpLoading(false);
    }
  };

  const handleReadSection = async (paperId: string, section: string): Promise<string> => {
    const existing = sectionTexts[paperId]?.[section];
    if (existing !== undefined) return existing;

    const text = await readPaperSection(paperId, section, createOpenAlexBackend());
    setSectionTexts((prev) => ({
      ...prev,
      [paperId]: {
        ...(prev[paperId] ?? {}),
        [section]: text,
      },
    }));
    return text;
  };

  const handleDismissAbstention = () => {
    setSession(createEmptySurveySession(activeColumns));
    setSectionTexts({});
    setSelectedPaperId(null);
  };

  const handleExportMarkdown = () => {
    const markdown = exportSurveyMarkdown(effectiveSession);
    triggerDownload('paperpilot-survey.md', markdown, 'text/markdown;charset=utf-8');
  };

  const handleExportJson = () => {
    const json = exportSurveyJson(effectiveSession);
    triggerDownload('paperpilot-survey.json', json, 'application/json;charset=utf-8');
  };

  const tabs: Array<{
    id: WorkspaceTab;
    label: string;
    mobileLabel: string;
    count: number;
    icon: typeof Table2;
  }> = [
      {
        id: 'table',
        label: 'Typed Comparison Table',
        mobileLabel: 'Matrix',
        count: effectiveSession.comparison_rows.length,
        icon: Table2,
      },
      {
        id: 'graph',
        label: 'Citation Network Graph',
        mobileLabel: 'Citations',
        count: effectiveSession.citation_edges.length,
        icon: GitBranch,
      },
      {
        id: 'literature',
        label: 'Literature & Sections',
        mobileLabel: 'Papers',
        count: effectiveSession.papers.length,
        icon: BookOpen,
      },
    ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col overflow-x-hidden">
      <HeaderBar
        onExportMarkdown={handleExportMarkdown}
        onExportJson={handleExportJson}
      />

      <SearchToolbar
        query={query}
        onQueryChange={setQuery}
        onSubmitSearch={(topic) => void handleRunSurvey(topic)}
        isLoading={isSearching}
        customColumnsSpec={customColumnsSpec}
        onCustomColumnsSpecChange={setCustomColumnsSpec}
        onResetDefaultColumns={handleResetDefaultColumns}
        parsedColumns={activeColumns}
      />

      <div className="flex-1 max-w-[1600px] w-full mx-auto flex flex-col lg:flex-row">
        {/* Main Workspace Canvas */}
        <main className="flex-1 min-w-0 px-3 sm:px-6 py-5 space-y-4">
          {/* Abstention / Trap Protection Banner */}
          {effectiveSession.abstained && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3.5 text-amber-950 flex items-start justify-between gap-3"
            >
              <div className="flex items-start gap-3 min-w-0">
                <AlertTriangle
                  className="w-4 h-4 text-amber-600 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <div className="text-xs sm:text-sm font-semibold text-amber-950">
                    Corpus Abstention &mdash; Zero Ungrounded Claims Generated
                  </div>
                  <p className="mt-1 text-xs text-amber-900/90 leading-relaxed">
                    {effectiveSession.abstain_reason ||
                      'No relevant evidence was found in the active closed corpus for this query. No paper IDs, metrics, or citations were fabricated.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleDismissAbstention}
                aria-label="Dismiss abstention notice"
                className="p-1 rounded-md text-amber-700 hover:bg-amber-100 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Subtle Blueprint Ready Guidance */}
          {effectiveSession.papers.length === 0 && !effectiveSession.abstained && (
            <div className="rounded-xl border border-slate-200/90 bg-white px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
              <span>
                <strong className="font-semibold text-slate-800">Workspace Blueprint Ready</strong>{' '}
                &mdash; Search a topic above or customize typed columns to populate grounded comparisons and citation links.
              </span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800 flex items-center justify-between gap-3"
            >
              <span>{errorMessage}</span>
              <button
                type="button"
                onClick={() => setErrorMessage(null)}
                aria-label="Dismiss error"
                className="p-1 rounded text-red-600 hover:bg-red-100 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Workspace Tab Navigation */}
          <div
            role="tablist"
            aria-label="Survey workspace views"
            className="flex items-center gap-1 border-b border-slate-200"
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  role="tab"
                  type="button"
                  aria-selected={isActive}
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 px-3 sm:px-4 py-2.5 text-xs sm:text-sm font-medium border-b-2 -mb-px transition-colors cursor-pointer whitespace-nowrap ${isActive
                    ? 'border-indigo-600 text-indigo-700'
                    : 'border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300'
                    }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span className="sm:hidden">{tab.mobileLabel}</span>
                  <span className="hidden sm:inline">{tab.label}</span>
                  <span
                    className={`font-mono text-[11px] tabular-nums px-1.5 py-0.5 rounded ${isActive
                      ? 'bg-indigo-50 text-indigo-700'
                      : 'bg-slate-100 text-slate-500'
                      }`}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Active Workspace View */}
          <div role="tabpanel">
            {activeTab === 'table' && (
              <ComparisonTable
                papers={effectiveSession.papers}
                columns={effectiveSession.comparison_columns}
                rows={effectiveSession.comparison_rows}
                selectedPaperId={selectedPaperId}
                onSelectPaper={setSelectedPaperId}
              />
            )}

            {activeTab === 'graph' && (
              <CitationGraph
                papers={effectiveSession.papers}
                citationEdges={effectiveSession.citation_edges}
                selectedPaperId={selectedPaperId}
                onSelectPaper={setSelectedPaperId}
              />
            )}

            {activeTab === 'literature' && (
              <LiteratureExplorer
                papers={effectiveSession.papers}
                sectionTexts={sectionTexts}
                selectedPaperId={selectedPaperId}
                onSelectPaper={setSelectedPaperId}
                onReadSection={handleReadSection}
              />
            )}
          </div>
        </main>

        {/* Right Sidebar: Grounded Colleague Q&A + Open Research Gaps */}
        <ColleagueChat
          session={effectiveSession}
          isLoading={isFollowUpLoading}
          onAskFollowUp={(q) => void handleAskFollowUp(q)}
          onSelectPaper={setSelectedPaperId}
        />
      </div>
    </div>
  );
}

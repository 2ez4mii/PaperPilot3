import { useState } from 'react';
import { BookText, ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import type { PaperMetadata } from '../types/paperpilot';
import { formatAuthorsShort } from '../utils/paperpilotUtils';

interface LiteratureExplorerProps {
  papers: PaperMetadata[];
  sectionTexts: Record<string, Record<string, string>>;
  selectedPaperId: string | null;
  onSelectPaper: (paperId: string) => void;
  onReadSection: (paperId: string, section: string) => Promise<string>;
}

const BLUEPRINT_CARDS = [
  {
    id: '[PAPER_ID_01]',
    year: '[YYYY]',
    title: '[Retrieved Paper Title from Closed-Corpus Metadata]',
    authors: '[First Author, Second Author, ...]',
    abstract:
      '[Full abstract text returned by get_metadata(paper_id). Click any section chip below to inspect body text via read(paper_id, section).]',
    sections: ['Introduction', 'Methodology', 'Experiments', 'Limitations'],
  },
  {
    id: '[PAPER_ID_02]',
    year: '[YYYY]',
    title: '[Retrieved Paper Title from Closed-Corpus Metadata]',
    authors: '[First Author, Second Author, ...]',
    abstract:
      '[Full abstract text returned by get_metadata(paper_id). Section chips reflect the exact section headings discovered via list_sections(paper_id).]',
    sections: ['Background', 'Approach', 'Evaluation', 'Discussion'],
  },
];

export function LiteratureExplorer({
  papers,
  sectionTexts,
  selectedPaperId,
  onSelectPaper,
  onReadSection,
}: LiteratureExplorerProps) {
  const [expandedSection, setExpandedSection] = useState<{
    paperId: string;
    section: string;
  } | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  if (papers.length === 0) {
    return (
      <div className="grid grid-cols-1 gap-4">
        {BLUEPRINT_CARDS.map((card) => (
          <article
            key={card.id}
            className="rounded-xl border border-dashed border-slate-300/90 bg-white/80 p-5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-slate-400 bg-slate-100 border border-slate-200/80 rounded px-2 py-0.5">
                {card.id}
              </span>
              <span className="font-mono text-xs text-slate-400">{card.year}</span>
            </div>

            <h3 className="mt-2.5 text-sm font-semibold text-slate-400">
              {card.title}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">{card.authors}</p>
            <p className="mt-3 text-xs text-slate-400 leading-relaxed">
              {card.abstract}
            </p>

            <div className="mt-4 pt-3 border-t border-slate-100 flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-slate-400 mr-1">
                Sections:
              </span>
              {card.sections.map((sec) => (
                <span
                  key={sec}
                  className="inline-flex items-center font-mono text-[11px] text-slate-400 bg-slate-50 border border-dashed border-slate-200 rounded-md px-2 py-0.5"
                >
                  [{sec}]
                </span>
              ))}
            </div>
          </article>
        ))}
      </div>
    );
  }

  const handleToggleSection = async (paperId: string, section: string) => {
    onSelectPaper(paperId);
    if (
      expandedSection &&
      expandedSection.paperId === paperId &&
      expandedSection.section === section
    ) {
      setExpandedSection(null);
      return;
    }

    setExpandedSection({ paperId, section });
    const cached = sectionTexts[paperId]?.[section];
    if (cached !== undefined) return;

    const key = `${paperId}::${section}`;
    setLoadingKey(key);
    try {
      await onReadSection(paperId, section);
    } finally {
      setLoadingKey((current) => (current === key ? null : current));
    }
  };

  return (
    <div className="space-y-4">
      {papers.map((paper) => {
        const isSelected = selectedPaperId === paper.paper_id;
        const activeSec =
          expandedSection?.paperId === paper.paper_id ? expandedSection.section : null;
        const activeText = activeSec ? sectionTexts[paper.paper_id]?.[activeSec] : undefined;
        const isLoadingSec = activeSec ? loadingKey === `${paper.paper_id}::${activeSec}` : false;

        return (
          <article
            key={paper.paper_id}
            className={`rounded-xl border bg-white p-5 transition-colors ${
              isSelected ? 'border-indigo-300 ring-1 ring-indigo-100' : 'border-slate-200'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-semibold text-indigo-700 bg-indigo-50 border border-indigo-100 rounded px-2 py-0.5">
                  {paper.paper_id}
                </span>
                <span className="text-xs text-slate-500">
                  {formatAuthorsShort(paper.authors)}
                </span>
              </div>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                {paper.year}
              </span>
            </div>

            <h3 className="mt-2 font-display text-sm sm:text-base font-semibold text-slate-900 leading-snug">
              <button
                type="button"
                onClick={() => onSelectPaper(paper.paper_id)}
                className="text-left hover:text-indigo-700 transition-colors cursor-pointer"
              >
                {paper.title}
              </button>
            </h3>

            <p className="mt-2.5 text-xs sm:text-sm text-slate-600 leading-relaxed">
              {paper.abstract}
            </p>

            <div className="mt-4 pt-3 border-t border-slate-100">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 mr-1">
                  <BookText className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                  <span>Sections:</span>
                </span>

                {paper.sections.length === 0 ? (
                  <span className="text-xs text-slate-400">No sections indexed</span>
                ) : (
                  paper.sections.map((section) => {
                    const isOpen = activeSec === section;
                    return (
                      <button
                        key={section}
                        type="button"
                        onClick={() => void handleToggleSection(paper.paper_id, section)}
                        aria-expanded={isOpen}
                        className={`inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-md border transition-colors cursor-pointer ${
                          isOpen
                            ? 'bg-indigo-600 border-indigo-600 text-white font-medium'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100 hover:border-slate-300'
                        }`}
                      >
                        <span>{section}</span>
                        {isOpen ? (
                          <ChevronUp className="w-3 h-3" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="w-3 h-3 text-slate-400" aria-hidden="true" />
                        )}
                      </button>
                    );
                  })
                )}
              </div>

              {activeSec && (
                <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="font-mono text-[11px] font-semibold text-slate-700">
                      {paper.paper_id} &middot; {activeSec}
                    </span>
                  </div>
                  {isLoadingSec ? (
                    <div className="flex items-center gap-2 text-xs text-slate-500 py-2">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" />
                      <span>Loading section text...</span>
                    </div>
                  ) : activeText ? (
                    <p className="text-xs text-slate-700 leading-relaxed whitespace-pre-line">
                      {activeText}
                    </p>
                  ) : (
                    <p className="text-xs text-slate-400">
                      Section text is not available in the current corpus index.
                    </p>
                  )}
                </div>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}

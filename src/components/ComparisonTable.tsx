import { useState } from 'react';
import { Quote, X } from 'lucide-react';
import type {
  ComparisonColumn,
  ComparisonRow,
  PaperMetadata,
} from '../types/paperpilot';
import {
  NOT_REPORTED,
  formatAuthorsShort,
  formatColumnHeader,
} from '../utils/paperpilotUtils';

interface ComparisonTableProps {
  papers: PaperMetadata[];
  columns: ComparisonColumn[];
  rows: ComparisonRow[];
  selectedPaperId: string | null;
  onSelectPaper: (paperId: string) => void;
}

interface ActiveEvidence {
  paperId: string;
  paperTitle: string;
  column: ComparisonColumn;
  value: string | number;
  quote: string;
}

const BLUEPRINT_PLACEHOLDER_ROWS = [
  { idLabel: '[CORPUS_ID_01]', titleLabel: '[Retrieved paper title, authors & publication year]' },
  { idLabel: '[CORPUS_ID_02]', titleLabel: '[Retrieved paper title, authors & publication year]' },
  { idLabel: '[CORPUS_ID_03]', titleLabel: '[Retrieved paper title, authors & publication year]' },
];

export function ComparisonTable({
  papers,
  columns,
  rows,
  selectedPaperId,
  onSelectPaper,
}: ComparisonTableProps) {
  const [activeEvidence, setActiveEvidence] = useState<ActiveEvidence | null>(null);

  const papersById = new Map(papers.map((p) => [p.paper_id, p]));
  const isEmpty = papers.length === 0 || rows.length === 0;

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[640px]">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/90">
                <th
                  scope="col"
                  className="py-3 px-4 text-xs font-semibold text-slate-700 w-[260px] align-top"
                >
                  <div>Paper ID &amp; Title</div>
                  <div className="font-mono text-[11px] font-normal text-slate-400 mt-0.5">
                    corpus_id | authors | year
                  </div>
                </th>
                {columns.map((col) => {
                  const { title, meta } = formatColumnHeader(col);
                  return (
                    <th
                      key={col.name}
                      scope="col"
                      className="py-3 px-4 text-xs font-semibold text-slate-700 align-top"
                    >
                      <div className="font-mono text-slate-900">{title}</div>
                      <div className="text-[11px] font-normal text-slate-500 mt-0.5">
                        {meta}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-100">
              {isEmpty
                ? BLUEPRINT_PLACEHOLDER_ROWS.map((placeholder) => (
                    <tr key={placeholder.idLabel} className="bg-white">
                      <td className="py-4 px-4 align-top">
                        <div className="inline-block font-mono text-[11px] text-slate-400 bg-slate-100/80 border border-dashed border-slate-200 rounded px-1.5 py-0.5">
                          {placeholder.idLabel}
                        </div>
                        <p className="mt-1.5 text-xs text-slate-400 leading-relaxed">
                          {placeholder.titleLabel}
                        </p>
                      </td>
                      {columns.map((col) => (
                        <td key={col.name} className="py-4 px-4 align-top">
                          <div className="text-xs font-mono text-slate-400">
                            [Exact reported value or &quot;NOT_REPORTED&quot;]
                          </div>
                          <div className="mt-1 text-[11px] text-slate-400/90 leading-snug">
                            [Hover/click to inspect verbatim supporting quote from paper body]
                          </div>
                        </td>
                      ))}
                    </tr>
                  ))
                : rows.map((row) => {
                    const paper = papersById.get(row.paper_id);
                    const isSelectedRow = selectedPaperId === row.paper_id;
                    return (
                      <tr
                        key={row.paper_id}
                        className={`transition-colors ${
                          isSelectedRow ? 'bg-indigo-50/40' : 'hover:bg-slate-50/70'
                        }`}
                      >
                        <td className="py-3.5 px-4 align-top">
                          <button
                            type="button"
                            onClick={() => onSelectPaper(row.paper_id)}
                            className="text-left group cursor-pointer"
                          >
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-[11px] font-medium text-indigo-700 bg-indigo-50 border border-indigo-100 rounded px-1.5 py-0.5">
                                {row.paper_id}
                              </span>
                              {paper && (
                                <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                                  {paper.year}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 text-xs font-medium text-slate-900 group-hover:text-indigo-700 leading-snug">
                              {paper?.title ?? row.paper_id}
                            </div>
                            {paper && (
                              <div className="mt-0.5 text-[11px] text-slate-500">
                                {formatAuthorsShort(paper.authors)}
                              </div>
                            )}
                          </button>
                        </td>

                        {columns.map((col) => {
                          const cellValue = row.cells[col.name] ?? NOT_REPORTED;
                          const evidenceQuote = row.evidence[col.name] ?? '';
                          const isMissing = cellValue === NOT_REPORTED;
                          const isInspecting =
                            activeEvidence?.paperId === row.paper_id &&
                            activeEvidence?.column.name === col.name;

                          if (isMissing) {
                            return (
                              <td key={col.name} className="py-3.5 px-4 align-top">
                                <span className="font-mono text-xs text-slate-400">
                                  {NOT_REPORTED}
                                </span>
                              </td>
                            );
                          }

                          return (
                            <td key={col.name} className="py-3.5 px-4 align-top">
                              <button
                                type="button"
                                onClick={() => {
                                  onSelectPaper(row.paper_id);
                                  setActiveEvidence({
                                    paperId: row.paper_id,
                                    paperTitle: paper?.title ?? row.paper_id,
                                    column: col,
                                    value: cellValue,
                                    quote: evidenceQuote,
                                  });
                                }}
                                title={
                                  evidenceQuote
                                    ? `Verbatim evidence: "${evidenceQuote}"`
                                    : 'Click to inspect evidence'
                                }
                                className={`text-left w-full rounded-lg p-1.5 -m-1.5 transition-colors cursor-pointer ${
                                  isInspecting
                                    ? 'bg-indigo-50 ring-1 ring-indigo-300'
                                    : 'hover:bg-slate-100/80'
                                }`}
                              >
                                <div
                                  className={`text-xs font-medium text-slate-900 ${
                                    col.type === 'numeric' ? 'font-mono tabular-nums' : ''
                                  }`}
                                >
                                  {cellValue}
                                  {col.type === 'numeric' && col.unit ? (
                                    <span className="text-slate-400 font-normal ml-1">
                                      {col.unit}
                                    </span>
                                  ) : null}
                                </div>
                                {evidenceQuote && (
                                  <div className="mt-1 inline-flex items-center gap-1 text-[11px] text-indigo-600">
                                    <Quote className="w-3 h-3 shrink-0" aria-hidden="true" />
                                    <span>Inspect quote</span>
                                  </div>
                                )}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
            </tbody>
          </table>
        </div>
      </div>

      {activeEvidence && (
        <div
          role="region"
          aria-label="Cell verbatim evidence"
          className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-4"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs font-semibold text-indigo-700 bg-white border border-indigo-200 rounded px-1.5 py-0.5">
                  {activeEvidence.paperId}
                </span>
                <span className="font-mono text-xs text-slate-700">
                  {activeEvidence.column.name}
                </span>
                <span className="text-xs text-slate-400">&rarr;</span>
                <span className="font-mono text-xs font-semibold text-slate-900 tabular-nums">
                  {activeEvidence.value}
                  {activeEvidence.column.unit ? ` ${activeEvidence.column.unit}` : ''}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-600 truncate">
                {activeEvidence.paperTitle}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setActiveEvidence(null)}
              aria-label="Close evidence panel"
              className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-white transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <blockquote className="mt-3 rounded-lg border border-slate-200/90 bg-white px-3.5 py-2.5 text-xs text-slate-700 leading-relaxed">
            {activeEvidence.quote ? (
              <>
                <span className="text-slate-400 mr-1">&ldquo;</span>
                {activeEvidence.quote}
                <span className="text-slate-400 ml-1">&rdquo;</span>
              </>
            ) : (
              <span className="text-slate-400">
                No verbatim evidence quote was attached to this extracted cell.
              </span>
            )}
          </blockquote>
        </div>
      )}
    </div>
  );
}

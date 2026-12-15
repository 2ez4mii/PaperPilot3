import { useState, type FormEvent } from 'react';
import { ChevronDown, ChevronUp, Loader2, RotateCcw, Search, SlidersHorizontal } from 'lucide-react';
import type { ComparisonColumn } from '../types/paperpilot';
import { formatColumnHeader } from '../utils/paperpilotUtils';

interface SearchToolbarProps {
  query: string;
  onQueryChange: (value: string) => void;
  onSubmitSearch: (topic: string) => void;
  isLoading: boolean;
  customColumnsSpec: string;
  onCustomColumnsSpecChange: (raw: string) => void;
  onResetDefaultColumns: () => void;
  parsedColumns: ComparisonColumn[];
}

const EXAMPLE_COLUMN_LINE = 'attack_success_rate | numeric | percent | AdvBench';

export function SearchToolbar({
  query,
  onQueryChange,
  onSubmitSearch,
  isLoading,
  customColumnsSpec,
  onCustomColumnsSpecChange,
  onResetDefaultColumns,
  parsedColumns,
}: SearchToolbarProps) {
  const [columnsOpen, setColumnsOpen] = useState(false);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed || isLoading) return;
    onSubmitSearch(trimmed);
  };

  const handleAppendExample = () => {
    const trimmed = customColumnsSpec.trim();
    if (trimmed.toLowerCase().includes('attack_success_rate')) return;
    const next = trimmed ? `${trimmed}\n${EXAMPLE_COLUMN_LINE}` : EXAMPLE_COLUMN_LINE;
    onCustomColumnsSpecChange(next);
  };

  return (
    <section
      aria-label="Research survey query"
      className="bg-white border-b border-slate-200"
    >
      <div className="max-w-[1600px] mx-auto px-3 sm:px-6 py-3.5">
        <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
          <div className="relative flex-1 min-w-0">
            <Search
              className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Ask a research question or enter a survey topic (e.g., jailbreak defenses on AdvBench)..."
              aria-label="Research topic or question"
              className="w-full h-10 pl-10 pr-4 rounded-lg border border-slate-200 bg-slate-50/70 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 transition-colors"
            />
          </div>

          <div className="flex items-center gap-2 shrink-0 w-full sm:w-auto">
            <button
              type="button"
              onClick={() => setColumnsOpen((prev) => !prev)}
              aria-expanded={columnsOpen}
              aria-controls="custom-columns-panel"
              className={`flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                columnsOpen
                  ? 'border-indigo-200 bg-indigo-50/70 text-indigo-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 hover:border-slate-300'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Custom Comparison Columns</span>
              <span className="sm:hidden">Columns</span>
              <span className="font-mono text-[11px] tabular-nums px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                {parsedColumns.length}
              </span>
              {columnsOpen ? (
                <ChevronUp className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
              )}
            </button>

            <button
              type="submit"
              disabled={isLoading || !query.trim()}
              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 h-10 px-4 rounded-lg bg-indigo-600 text-white text-xs sm:text-sm font-medium hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
            >
              {isLoading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>Synthesizing...</span>
                </>
              ) : (
                <span>Run Survey</span>
              )}
            </button>
          </div>
        </form>

        {columnsOpen && (
          <div
            id="custom-columns-panel"
            className="mt-3 p-4 rounded-xl border border-slate-200 bg-slate-50/75"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2.5">
              <div className="min-w-0">
                <h2 className="text-xs font-semibold text-slate-800">
                  Typed Comparison Matrix Schema
                </h2>
                <p className="text-xs text-slate-500 mt-1 flex flex-wrap items-center gap-1.5">
                  <span>One column per line:</span>
                  <code className="font-mono text-[11px] text-slate-700 bg-white px-2 py-0.5 rounded border border-slate-200 max-w-full overflow-x-auto">
                    name | type | unit | setting | allowed1, allowed2
                  </code>
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleAppendExample}
                  className="text-xs font-medium text-indigo-600 hover:text-indigo-700 px-2.5 py-1 rounded-md hover:bg-indigo-50 transition-colors cursor-pointer"
                >
                  + Add AdvBench ASR Example
                </button>
                <button
                  type="button"
                  onClick={onResetDefaultColumns}
                  className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 px-2.5 py-1 rounded-md hover:bg-slate-200/60 transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  <span>Reset Defaults</span>
                </button>
              </div>
            </div>

            <textarea
              value={customColumnsSpec}
              onChange={(e) => onCustomColumnsSpecChange(e.target.value)}
              rows={4}
              aria-label="Custom comparison columns specification"
              placeholder="attack_success_rate | numeric | percent | AdvBench"
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2.5 font-mono text-xs text-slate-800 leading-relaxed focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15 resize-y"
            />

            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium text-slate-500">Active columns:</span>
              {parsedColumns.length === 0 ? (
                <span className="text-[11px] text-amber-700">
                  Add at least one column line above to define the typed table schema.
                </span>
              ) : (
                parsedColumns.map((col) => {
                  const { title, meta } = formatColumnHeader(col);
                  return (
                    <span
                      key={col.name}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-slate-200 bg-white text-[11px] text-slate-700"
                    >
                      <span className="font-mono font-medium text-slate-900">{title}</span>
                      <span className="text-slate-400">({meta})</span>
                    </span>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

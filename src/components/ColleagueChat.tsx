import { useState, type FormEvent } from 'react';
import { ArrowUpRight, Compass, Loader2, Quote, Send, X } from 'lucide-react';
import type { GroundedClaim, PaperMetadata, SurveySession } from '../types/paperpilot';

interface ColleagueChatProps {
  session: SurveySession;
  isLoading: boolean;
  onAskFollowUp: (question: string) => void;
  onSelectPaper: (paperId: string) => void;
}

const BLUEPRINT_GAP_PROMPTS = [
  '[Single-part follow-up question targeting a NOT_REPORTED metric or setting]',
  '[Single-part follow-up question probing a stated methodological limitation]',
  '[Single-part follow-up question comparing conflicting findings across retrieved papers]',
];

export function ColleagueChat({
  session,
  isLoading,
  onAskFollowUp,
  onSelectPaper,
}: ColleagueChatProps) {
  const [input, setInput] = useState('');
  const [inspectedClaim, setInspectedClaim] = useState<GroundedClaim | null>(null);

  const papersById = new Map<string, PaperMetadata>(
    session.papers.map((p) => [p.paper_id, p])
  );
  const hasPapers = session.papers.length > 0;
  const hasSynthesis = Boolean(session.answer) || session.claims.length > 0;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || !hasPapers || isLoading) return;
    setInput('');
    onAskFollowUp(trimmed);
  };

  return (
    <aside
      aria-label="Grounded Colleague Q&A and Open Research Gaps"
      className="w-full lg:w-[390px] xl:w-[420px] shrink-0 border-t lg:border-t-0 lg:border-l border-slate-200 bg-white flex flex-col"
    >
      {/* Top Pane: Grounded Colleague Q&A */}
      <div className="p-4 sm:p-5 flex-1 flex flex-col min-h-0">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
          <h2 className="font-display text-sm font-semibold text-slate-900">
            Grounded Colleague Q&amp;A
          </h2>
          {session.claims.length > 0 && (
            <span className="font-mono text-[11px] text-slate-500 tabular-nums">
              {session.claims.length} verified {session.claims.length === 1 ? 'claim' : 'claims'}
            </span>
          )}
        </div>

        <div className="mt-4 flex-1 space-y-4 overflow-y-auto">
          {!hasSynthesis ? (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-4 space-y-2.5">
              {session.abstained ? (
                <>
                  <p className="text-xs font-medium text-amber-900">
                    Synthesis abstained for the current query.
                  </p>
                  <p className="text-xs text-slate-500 leading-relaxed">
                    No claims or inline paper IDs were emitted because the closed corpus returned no supporting evidence.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-xs font-medium text-slate-700">
                    Verbatim-Grounded Synthesis
                  </p>
                  <p className="text-xs text-slate-500 leading-relaxed">
                    Once papers are retrieved from the closed corpus, synthesized answers will render every claim with an inline{' '}
                    <span className="font-mono text-[11px] text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded">
                      [paper_id]
                    </span>{' '}
                    chip. Hover or click any chip to inspect its verbatim supporting quote (&ge; 6 words) from the paper body.
                  </p>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {session.answer && (
                <div className="text-xs sm:text-[13px] text-slate-700 leading-relaxed whitespace-pre-line">
                  {session.answer}
                </div>
              )}

              {session.claims.length > 0 && (
                <div className="space-y-2.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Grounded Claims
                  </div>
                  <ul className="space-y-2">
                    {session.claims.map((claim, idx) => {
                      const isActive =
                        inspectedClaim?.paper_id === claim.paper_id &&
                        inspectedClaim?.quote === claim.quote;
                      return (
                        <li
                          key={`${claim.paper_id}-${idx}`}
                          className="rounded-lg border border-slate-200/80 bg-slate-50/50 p-3 text-xs text-slate-700 leading-relaxed"
                        >
                          <span>{claim.text} </span>
                          <button
                            type="button"
                            onMouseEnter={() => setInspectedClaim(claim)}
                            onClick={() => {
                              setInspectedClaim(claim);
                              onSelectPaper(claim.paper_id);
                            }}
                            aria-label={`Inspect verbatim quote from ${claim.paper_id}`}
                            className={`inline-flex items-center gap-1 font-mono text-[11px] font-medium px-1.5 py-0.5 rounded transition-colors cursor-pointer align-baseline ${
                              isActive
                                ? 'bg-indigo-600 text-white'
                                : 'bg-indigo-50 text-indigo-700 border border-indigo-200/80 hover:bg-indigo-100'
                            }`}
                          >
                            <span>[{claim.paper_id}]</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {inspectedClaim && (
                <div
                  role="region"
                  aria-label="Verbatim supporting quote"
                  className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <Quote className="w-3.5 h-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
                        <span className="font-mono text-[11px] font-semibold text-indigo-700">
                          {inspectedClaim.paper_id}
                        </span>
                      </div>
                      {papersById.get(inspectedClaim.paper_id)?.title && (
                        <p className="mt-0.5 text-[11px] text-slate-600 truncate">
                          {papersById.get(inspectedClaim.paper_id)?.title}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setInspectedClaim(null)}
                      aria-label="Close verbatim quote"
                      className="p-0.5 rounded text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <blockquote className="mt-2 rounded-lg bg-white border border-indigo-100 px-3 py-2 text-xs text-slate-700 leading-relaxed">
                    &ldquo;{inspectedClaim.quote}&rdquo;
                  </blockquote>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Grounded follow-up input */}
        <form onSubmit={handleSubmit} className="mt-4 pt-3 border-t border-slate-100">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={!hasPapers || isLoading}
              aria-label="Ask a grounded follow-up question"
              placeholder={
                hasPapers
                  ? 'Ask a follow-up grounded in loaded papers...'
                  : 'Retrieve corpus papers to ask grounded follow-ups...'
              }
              className="flex-1 min-w-0 h-9 px-3 rounded-lg border border-slate-200 bg-slate-50/70 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
            />
            <button
              type="submit"
              disabled={!hasPapers || isLoading || !input.trim()}
              aria-label="Send follow-up question"
              className="h-9 w-9 rounded-lg bg-slate-900 text-white flex items-center justify-center hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
            >
              {isLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Send className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Bottom Card: Open Research Gaps (Ask Next) */}
      <div className="border-t border-slate-200 bg-slate-50/60 p-4 sm:p-5">
        <div className="flex items-center gap-2 mb-3">
          <Compass className="w-4 h-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <h3 className="font-display text-xs font-semibold text-slate-900">
            Open Research Gaps (Ask Next)
          </h3>
        </div>

        {session.followup_questions.length > 0 ? (
          <div className="space-y-2">
            {session.followup_questions.map((question, idx) => (
              <button
                key={`${idx}-${question}`}
                type="button"
                disabled={isLoading}
                onClick={() => onAskFollowUp(question)}
                className="w-full text-left group rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-xs text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/40 hover:text-indigo-900 transition-colors flex items-start justify-between gap-2 cursor-pointer disabled:opacity-50"
              >
                <span className="leading-snug">{question}</span>
                <ArrowUpRight
                  className="w-3.5 h-3.5 text-slate-400 group-hover:text-indigo-600 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
              </button>
            ))}
          </div>
        ) : (
          <div className="space-y-2">
            {BLUEPRINT_GAP_PROMPTS.map((placeholder, idx) => (
              <div
                key={idx}
                className="rounded-lg border border-dashed border-slate-200 bg-white/70 px-3 py-2 text-[11px] text-slate-400 leading-snug"
              >
                {placeholder}
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}

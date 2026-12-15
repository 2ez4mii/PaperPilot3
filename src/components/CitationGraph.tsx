import { useMemo } from 'react';
import { ArrowRight } from 'lucide-react';
import type { CitationEdge, PaperMetadata } from '../types/paperpilot';
import { computeDirectedGraphLayout, formatAuthorsShort } from '../utils/paperpilotUtils';

interface CitationGraphProps {
  papers: PaperMetadata[];
  citationEdges: CitationEdge[];
  selectedPaperId: string | null;
  onSelectPaper: (paperId: string) => void;
}

const SVG_WIDTH = 720;
const SVG_HEIGHT = 420;

export function CitationGraph({
  papers,
  citationEdges,
  selectedPaperId,
  onSelectPaper,
}: CitationGraphProps) {
  const layout = useMemo(
    () => computeDirectedGraphLayout(papers, citationEdges, SVG_WIDTH, SVG_HEIGHT),
    [papers, citationEdges]
  );

  if (papers.length === 0) {
    return (
      <div className="rounded-xl border-2 border-dashed border-slate-300/90 bg-slate-50/70 p-8 sm:p-12 flex flex-col items-center justify-center text-center min-h-[380px]">
        <svg
          width="220"
          height="92"
          viewBox="0 0 220 92"
          fill="none"
          aria-hidden="true"
          className="mb-5 text-slate-300"
        >
          <defs>
            <marker
              id="blueprint-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
            </marker>
          </defs>
          <line
            x1="52"
            y1="46"
            x2="96"
            y2="30"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="4 4"
            markerEnd="url(#blueprint-arrow)"
          />
          <line
            x1="168"
            y1="62"
            x2="128"
            y2="36"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="4 4"
            markerEnd="url(#blueprint-arrow)"
          />
          <line
            x1="54"
            y1="52"
            x2="162"
            y2="65"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="4 4"
            markerEnd="url(#blueprint-arrow)"
          />
          <circle cx="36" cy="48" r="16" fill="#ffffff" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 3" />
          <circle cx="114" cy="24" r="18" fill="#ffffff" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 3" />
          <circle cx="184" cy="66" r="16" fill="#ffffff" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 3" />
        </svg>

        <p className="font-mono text-xs sm:text-sm text-slate-600 max-w-xl leading-relaxed">
          [Directed Citation Graph: Nodes = retrieved corpus IDs, Edges = verified [citing, cited] references]
        </p>
        <p className="mt-2 text-xs text-slate-400 max-w-md leading-relaxed">
          Once closed-corpus retrieval populates this survey, nodes scale by in-corpus citations and arrows strictly connect retrieved papers.
        </p>
      </div>
    );
  }

  const selectedPaper = papers.find((p) => p.paper_id === selectedPaperId) ?? layout.nodes[0]?.paper;
  const citingThis = selectedPaper
    ? citationEdges.filter(([, cited]) => cited === selectedPaper.paper_id).map(([citing]) => citing)
    : [];
  const citedByThis = selectedPaper
    ? citationEdges.filter(([citing]) => citing === selectedPaper.paper_id).map(([, cited]) => cited)
    : [];

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <span>
            <strong className="font-medium text-slate-700 tabular-nums">{papers.length}</strong> corpus nodes &middot;{' '}
            <strong className="font-medium text-slate-700 tabular-nums">{layout.edges.length}</strong> verified edges
          </span>
          <span className="font-mono text-[11px] text-slate-400">
            Direction: citing &rarr; cited
          </span>
        </div>

        <div className="w-full overflow-x-auto bg-slate-50/30">
          <svg
            viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
            className="w-full h-[360px] sm:h-[420px] select-none"
            role="img"
            aria-label="Directed citation network between retrieved corpus papers"
          >
            <defs>
              <marker
                id="citation-arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8" />
              </marker>
              <marker
                id="citation-arrow-active"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#4f46e5" />
              </marker>
            </defs>

            {layout.edges.map((edge) => {
              const isHighlighted =
                selectedPaper &&
                (edge.citing === selectedPaper.paper_id || edge.cited === selectedPaper.paper_id);
              return (
                <line
                  key={`${edge.citing}->${edge.cited}`}
                  x1={edge.x1}
                  y1={edge.y1}
                  x2={edge.x2}
                  y2={edge.y2}
                  stroke={isHighlighted ? '#4f46e5' : '#cbd5e1'}
                  strokeWidth={isHighlighted ? 2 : 1.5}
                  markerEnd={
                    isHighlighted ? 'url(#citation-arrow-active)' : 'url(#citation-arrow)'
                  }
                />
              );
            })}

            {layout.nodes.map((node) => {
              const isSelected = selectedPaper?.paper_id === node.paper.paper_id;
              return (
                <g
                  key={node.paper.paper_id}
                  onClick={() => onSelectPaper(node.paper.paper_id)}
                  className="cursor-pointer"
                >
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={node.radius}
                    fill={isSelected ? '#4f46e5' : '#ffffff'}
                    stroke={isSelected ? '#312e81' : '#64748b'}
                    strokeWidth={isSelected ? 2.5 : 1.5}
                  />
                  <text
                    x={node.x}
                    y={node.y + 4}
                    textAnchor="middle"
                    className="font-mono text-[10px] font-semibold"
                    fill={isSelected ? '#ffffff' : '#0f172a'}
                  >
                    {node.paper.paper_id.slice(0, 10)}
                  </text>
                  <text
                    x={node.x}
                    y={node.y + node.radius + 14}
                    textAnchor="middle"
                    className="font-sans text-[10px]"
                    fill="#475569"
                  >
                    {node.paper.year}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </div>

      {selectedPaper && (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-semibold text-indigo-700 bg-indigo-50 border border-indigo-100 rounded px-1.5 py-0.5">
              {selectedPaper.paper_id}
            </span>
            <span className="font-mono text-xs text-slate-400 tabular-nums">
              {selectedPaper.year}
            </span>
            <span className="text-xs text-slate-500">
              {formatAuthorsShort(selectedPaper.authors)}
            </span>
          </div>
          <h3 className="mt-1.5 text-sm font-semibold text-slate-900">
            {selectedPaper.title}
          </h3>
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div className="rounded-lg bg-slate-50 border border-slate-100 p-2.5">
              <div className="text-[11px] font-medium text-slate-500 mb-1">
                Cites in survey ({citedByThis.length})
              </div>
              {citedByThis.length === 0 ? (
                <span className="text-slate-400">None in active corpus</span>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {citedByThis.map((id) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onSelectPaper(id)}
                      className="inline-flex items-center gap-1 font-mono text-[11px] text-indigo-700 bg-white border border-slate-200 rounded px-1.5 py-0.5 hover:border-indigo-300 cursor-pointer"
                    >
                      <ArrowRight className="w-3 h-3" aria-hidden="true" />
                      {id}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-lg bg-slate-50 border border-slate-100 p-2.5">
              <div className="text-[11px] font-medium text-slate-500 mb-1">
                Cited by in survey ({citingThis.length})
              </div>
              {citingThis.length === 0 ? (
                <span className="text-slate-400">None in active corpus</span>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {citingThis.map((id) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onSelectPaper(id)}
                      className="font-mono text-[11px] text-slate-700 bg-white border border-slate-200 rounded px-1.5 py-0.5 hover:border-indigo-300 hover:text-indigo-700 cursor-pointer"
                    >
                      {id}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

import { BookOpen, Download, FileJson } from 'lucide-react';

interface HeaderBarProps {
  onExportMarkdown: () => void;
  onExportJson: () => void;
}

export function HeaderBar({ onExportMarkdown, onExportJson }: HeaderBarProps) {
  return (
    <header className="sticky top-0 z-30 h-15 bg-white/95 backdrop-blur-sm border-b border-slate-200">
      <div className="h-full max-w-[1600px] mx-auto px-3 sm:px-6 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
            <BookOpen className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="flex items-baseline gap-2.5 min-w-0">
            <span className="font-display text-base sm:text-lg font-semibold tracking-tight text-slate-900 truncate">
              PaperPilot
            </span>
            <span className="hidden md:inline-block h-3.5 w-px bg-slate-200" aria-hidden="true" />
            <span className="hidden md:inline text-xs text-slate-500 truncate">
              Living Academic Survey Workspace
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onExportMarkdown}
            className="inline-flex items-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-300 transition-colors cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
            <span className="sm:hidden">MD</span>
            <span className="hidden sm:inline">Export Markdown</span>
          </button>

          <button
            type="button"
            onClick={onExportJson}
            className="inline-flex items-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-300 transition-colors cursor-pointer"
          >
            <FileJson className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
            <span className="sm:hidden">JSON</span>
            <span className="hidden sm:inline">Export JSON</span>
          </button>
        </div>
      </div>
    </header>
  );
}

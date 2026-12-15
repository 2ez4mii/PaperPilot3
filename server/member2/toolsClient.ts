/**
 * Member 2: HTTP client for the four PaperPilot-Bench corpus tools.
 *
 * The bench console gives each item its own tools_url and expects
 *   POST {tools_url}/<tool>  with the tool's arguments as JSON
 *   -> {"result": ...} or {"error": "..."}
 *
 * Every successful result is also written into an EvidenceStore, so later checks only
 * accept paper IDs and quotes the corpus actually returned.
 *
 * NOTE for Member 1: corpusService.ts can wrap this client (or replace it) once the
 * dashboard retrieval is connected; the request/response shapes are the bench's.
 */

import { EvidenceStore } from './grounding';

export const TOOL_NAMES = ['search', 'read', 'list_sections', 'get_metadata'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Longest tool text handed back to the model; the full text still goes to the store. */
export const MAX_TEXT_TO_MODEL = 30_000;

export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
}

export interface ToolOutcome {
  ok: boolean;
  /** What the model sees: the result as text, or an error message. */
  text: string;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

function isFrontMatter(name: unknown): boolean {
  return typeof name === 'string' && name.trim().toLowerCase() === 'front matter';
}

export class BenchToolsClient {
  calls = 0;
  readonly log: ToolCallRecord[] = [];

  constructor(
    private readonly toolsUrl: string,
    readonly store: EvidenceStore,
    private readonly maxCalls: number | null = 15,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {}

  get budgetLeft(): number | null {
    return this.maxCalls === null ? null : Math.max(0, this.maxCalls - this.calls);
  }

  get budgetExhausted(): boolean {
    return this.maxCalls !== null && this.calls >= this.maxCalls;
  }

  async call(name: string, rawArgs: Record<string, unknown> | undefined): Promise<ToolOutcome> {
    const args = rawArgs ?? {};
    if (!(TOOL_NAMES as readonly string[]).includes(name)) {
      return { ok: false, text: `error: no tool named ${name}; the tools are ${TOOL_NAMES.join(', ')}` };
    }
    if (this.budgetExhausted) {
      return { ok: false, text: 'error: tool budget used up; give your final answer now' };
    }
    this.calls += 1;

    let payload: { result?: unknown; error?: string };
    try {
      const resp = await this.fetchImpl(`${this.toolsUrl.replace(/\/+$/, '')}/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(60_000),
      });
      payload = ((await resp.json()) ?? {}) as typeof payload;
      if (!resp.ok && !payload.error) payload.error = `HTTP ${resp.status} from ${name}`;
    } catch (err) {
      payload = { error: `could not reach the corpus tools: ${err instanceof Error ? err.message : String(err)}` };
    }

    if (payload.error !== undefined || !('result' in payload)) {
      this.log.push({ name, args, ok: false });
      return { ok: false, text: `error: ${payload.error ?? 'empty response'}` };
    }

    this.log.push({ name, args, ok: true });
    this.record(name as ToolName, args, payload.result);
    const text = typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result);
    return {
      ok: true,
      text:
        text.length > MAX_TEXT_TO_MODEL
          ? `${text.slice(0, MAX_TEXT_TO_MODEL)}\n[truncated ${text.length - MAX_TEXT_TO_MODEL} characters; read one section at a time]`
          : text,
    };
  }

  private record(name: ToolName, args: Record<string, unknown>, result: unknown): void {
    const store = this.store;
    const paperId = typeof args.paper_id === 'string' ? args.paper_id : '';

    if (name === 'search' && Array.isArray(result)) {
      for (const hit of result as Array<Record<string, unknown>>) {
        const id = String(hit.paper_id ?? '');
        const title = String(hit.title ?? '');
        store.addTitle(id, title);
        if (isFrontMatter(hit.section)) continue;
        let snippet = String(hit.snippet ?? '');
        // The "Title and abstract" chunk starts with the title, which the scorer won't accept.
        if (hit.section === 'Title and abstract' && title && snippet.startsWith(title)) {
          snippet = snippet.slice(title.length).replace(/^\.\s*/, '');
        }
        store.addText(id, snippet);
      }
      return;
    }

    if (name === 'get_metadata' && result && typeof result === 'object') {
      const meta = result as Record<string, unknown>;
      const id = String(meta.paper_id ?? paperId);
      store.addTitle(id, String(meta.title ?? ''));
      store.addText(id, String(meta.abstract ?? ''));
      return;
    }

    if (name === 'list_sections') {
      store.addKnownId(paperId);
      return;
    }

    if (name === 'read' && typeof result === 'string') {
      store.addKnownId(paperId);
      const section = args.section;
      if (typeof section === 'string' && section.trim()) {
        if (!isFrontMatter(section)) store.addText(paperId, result);
        return;
      }
      // Whole paper: "## <name>\n<text>" blocks joined by blank lines.
      for (const block of result.split(/\n\n(?=## )/)) {
        const m = block.match(/^## ([^\n]*)\n([\s\S]*)$/);
        if (!m) {
          store.addText(paperId, block);
        } else if (!isFrontMatter(m[1])) {
          store.addText(paperId, m[2]);
        }
      }
    }
  }
}

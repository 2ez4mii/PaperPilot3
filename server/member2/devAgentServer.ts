/**
 * Member 2: a standalone bench agent for testing the Member 2 task types now,
 * before the full /solve integration (Member 3) is ready.
 *
 *   npm run agent:member2            # listens on http://0.0.0.0:8001
 *
 * Then in the bench console (http://127.0.0.1:8765) use Agent URL
 *   http://host.docker.internal:8001   (console in Docker)
 *   http://127.0.0.1:8001              (console run natively)
 *
 * It answers comparison_table, grounded_claims and followup_questions. Other task types
 * (find_papers, citation_links: Member 1) get an abstain marked "unsupported" in the trace,
 * so read only the Member 2 rows of a run's scores.
 *
 * Member 3 can mount the same logic inside server.ts with handleSolve().
 *
 * Env (.env in the PaperPilot3 folder): GEMINI_API_KEY (required), GEMINI_MODEL,
 * MAX_TOOL_CALLS (default 15; "none" for no limit), MEMBER2_PORT (default 8001),
 * GEMINI_MIN_INTERVAL_MS (gap between Gemini requests, for free-tier rate limits).
 */

import 'dotenv/config';
import http from 'node:http';
import { createGeminiModel, DEFAULT_GEMINI_MODEL, type AgentModel } from './model';
import { isMember2Task, solveMember2Task, type BenchTask, type SolveResult } from './solvers';

export interface SolveRequestBody {
  task?: BenchTask;
  tools_url?: string;
  run_id?: string;
  item_id?: string;
}

/**
 * A solver for the Member 1 task types (find_papers, citation_links). Member 1 writes it;
 * it gets the same arguments as the Member 2 solvers and returns the same shape.
 */
export type Member1Solver = (
  task: BenchTask,
  toolsUrl: string,
  opts: { maxToolCalls: number | null; model?: AgentModel },
) => Promise<SolveResult>;

export const MEMBER1_TASK_TYPES = ['find_papers', 'citation_links'] as const;

/** Handles one bench /solve request body. Framework-free so express or node:http can call it. */
export async function handleSolve(
  body: SolveRequestBody,
  deps: { model: AgentModel; maxToolCalls: number | null; member1?: Member1Solver },
): Promise<SolveResult> {
  const task = body.task;
  if (!task || typeof task.type !== 'string' || typeof body.tools_url !== 'string') {
    throw new Error('request needs task and tools_url');
  }
  if (isMember2Task(task)) return solveMember2Task(task, body.tools_url, deps);
  if (deps.member1 && (MEMBER1_TASK_TYPES as readonly string[]).includes(task.type)) {
    return deps.member1(task, body.tools_url, { maxToolCalls: deps.maxToolCalls, model: deps.model });
  }
  return {
    abstain: true,
    output: { reason: `no solver is connected yet for task type ${task.type}` },
    trace: { unsupported: true },
  };
}

export function parseMaxToolCalls(raw: string | undefined): number | null {
  if (!raw) return 15;
  if (raw.toLowerCase() === 'none') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 15;
}

function main(): void {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    console.error('GEMINI_API_KEY is not set. Copy .env.example to .env and add your key.');
    process.exit(1);
  }
  const model = createGeminiModel({
    apiKey,
    model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    minIntervalMs: Number(process.env.GEMINI_MIN_INTERVAL_MS) || 0,
  });
  const maxToolCalls = parseMaxToolCalls(process.env.MAX_TOOL_CALLS);
  const port = Number(process.env.MEMBER2_PORT) || 8001;

  const send = (res: http.ServerResponse, code: number, obj: unknown) => {
    const data = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  };

  http
    .createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (req.method === 'GET' && path === '/health') {
        return send(res, 200, { name: `paperpilot-member2 (${model.name})` });
      }
      if (req.method !== 'POST' || path !== '/solve') return send(res, 404, { error: 'not found' });

      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', async () => {
        const started = Date.now();
        let body: SolveRequestBody;
        try {
          body = JSON.parse(raw);
        } catch {
          return send(res, 400, { error: 'body must be JSON' });
        }
        try {
          const result = await handleSolve(body, { model, maxToolCalls });
          const steps = result.trace.steps ?? 0;
          console.log(`${body.item_id ?? body.task?.id}: ${result.abstain ? 'abstain' : 'answered'} steps=${steps} ${((Date.now() - started) / 1000).toFixed(1)}s`);
          send(res, 200, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`${body.item_id ?? body.task?.id}: error ${message}`);
          send(res, 500, { error: message });
        }
      });
    })
    .listen(port, '0.0.0.0', () => {
      console.log(`Member 2 agent (${model.name}, tool budget ${maxToolCalls ?? 'none'}) on http://0.0.0.0:${port}`);
    });
}

if (process.argv[1] && /devAgentServer\.[tj]s$/.test(process.argv[1])) main();

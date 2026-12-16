/**
 * Bench routes for the main app (for Member 3).
 *
 * PaperPilot-Bench calls an agent at  GET <agent>/health  and  POST <agent>/solve.
 * This adds both routes to the existing express app in server.ts with one call, so the
 * website and the benchmark run on the same server and the same code:
 *
 *   import { mountBenchRoutes } from './server/member2/benchRoutes';
 *   ...
 *   app.use(express.json({ limit: '4mb' }));
 *   mountBenchRoutes(app);                       // put it before the vite / static catch-all
 *
 * Then the bench console's Agent URL is the app's address, e.g. http://127.0.0.1:3000
 * (or http://host.docker.internal:3000 when the console runs in Docker).
 *
 * Task routing:
 *   comparison_table, grounded_claims, followup_questions -> Member 2 (solveMember2Task)
 *   find_papers, citation_links -> Member 1's solver, once passed as { member1 }; until then
 *   those items abstain with trace.unsupported = true, so the run still completes.
 *
 * Env (.env): GEMINI_API_KEY, GEMINI_MODEL, MAX_TOOL_CALLS, GEMINI_MIN_INTERVAL_MS
 * (same as npm run agent:member2).
 */

import type { Express, Request, Response } from 'express';
import { handleSolve, parseMaxToolCalls, type Member1Solver, type SolveRequestBody } from './devAgentServer';
import { createGeminiModel, DEFAULT_GEMINI_MODEL, type AgentModel } from './model';

export interface BenchRouteOptions {
  /** Defaults to Gemini built from GEMINI_API_KEY / GEMINI_MODEL / GEMINI_MIN_INTERVAL_MS. */
  model?: AgentModel;
  /** Defaults to MAX_TOOL_CALLS, else 15. */
  maxToolCalls?: number | null;
  /** Member 1's find_papers / citation_links solver, when ready. */
  member1?: Member1Solver;
  /** Name the console shows for this agent. */
  name?: string;
}

function modelFromEnv(): AgentModel {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not set; the bench routes need it. Copy .env.example to .env and add your key.');
  }
  return createGeminiModel({
    apiKey,
    model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    minIntervalMs: Number(process.env.GEMINI_MIN_INTERVAL_MS) || 0,
  });
}

export function mountBenchRoutes(app: Express, opts: BenchRouteOptions = {}): void {
  const model = opts.model ?? modelFromEnv();
  const maxToolCalls = opts.maxToolCalls !== undefined ? opts.maxToolCalls : parseMaxToolCalls(process.env.MAX_TOOL_CALLS);
  const name = opts.name ?? `paperpilot (${model.name}${opts.member1 ? '' : ', Member 1 solver not connected'})`;

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ name });
  });

  app.post('/solve', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as SolveRequestBody;
    const started = Date.now();
    try {
      const result = await handleSolve(body, { model, maxToolCalls, member1: opts.member1 });
      const steps = result.trace.steps ?? 0;
      console.log(
        `[bench] ${body.item_id ?? body.task?.id}: ${result.abstain ? 'abstain' : 'answered'} steps=${steps} ${((Date.now() - started) / 1000).toFixed(1)}s`,
      );
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[bench] ${body.item_id ?? body.task?.id}: error ${message}`);
      res.status(message.startsWith('request needs') ? 400 : 500).json({ error: message });
    }
  });
}

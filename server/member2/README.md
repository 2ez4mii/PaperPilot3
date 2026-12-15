# Member 2: paper analysis and grounded Q&A

This folder answers three of the five PaperPilot-Bench task types: `comparison_table`, `grounded_claims` and `followup_questions`. Gemini calls the benchmark's four corpus tools in a loop. The code then checks the answer before sending it back.

## What the checks do

- **Paper IDs.** A claim or chosen row is kept only if its ID came back from a tool or was given in the task.
- **Quotes.** A quote is kept only if it appears in text the tools returned. The checks use the same normalization as `paperpilot-bench/scoring/normalize.py`. A quote that paraphrases the paper is replaced with the real corpus sentence. Quotes from a title or front matter are rejected.
- **Numbers.** A claim is dropped if one of its numbers is not in its quote. The benchmark scorer would give such a claim zero.
- **Table cells.** Numeric cells become plain numbers without "%" or "±". Enum cells are matched to an allowed value. Every requested paper gets a row, with `NOT_REPORTED` where nothing is found.
- **Follow-up questions.** The answer has 3 to 5 questions, single-part questions first.
- **Abstaining.** When nothing can be verified, the agent abstains in the format `{"abstain": true, "output": {"reason": ...}}`.

## Run it against the bench console

1. Copy `.env.example` to `.env` and set `GEMINI_API_KEY`. Never commit `.env`.
2. Install dependencies with `npm install --legacy-peer-deps`. The flag is needed because the pinned `esbuild` 0.25 conflicts with the `esbuild` version `vite` 8 asks for (`^0.27` or `^0.28`).
3. Start the agent with `npm run agent:member2`. It listens on port 8001.
4. In the console at http://127.0.0.1:8765, set the Agent URL to `http://host.docker.internal:8001` if the console runs in Docker, or `http://127.0.0.1:8001` if it runs natively. Then click **Check** and run **Dev**.

`find_papers` and `citation_links` belong to Member 1, and this dev server answers them with an "unsupported" abstain. Read only the Member 2 rows of its scores.

## For Member 3: mounting it in server.ts

```ts
import { handleSolve } from './server/member2/devAgentServer';
import { createGeminiModel } from './server/member2/model';

const model = createGeminiModel({ apiKey: process.env.GEMINI_API_KEY!, model: process.env.GEMINI_MODEL });
app.get('/health', (_req, res) => res.json({ name: 'paperpilot' }));
app.post('/solve', async (req, res) => {
  // Route find_papers and citation_links to Member 1's solvers first.
  try { res.json(await handleSolve(req.body, { model, maxToolCalls: 15 })); }
  catch (e) { res.status(500).json({ error: String(e) }); }
});
```

## Tests

Run `npm run test:member2`. The tests use a fake model and a fake corpus, so they need no API key and no network.

## Files

| File | Purpose |
|---|---|
| `grounding.ts` | Quote and number checks that mirror the scorer, plus the store of text the tools returned |
| `toolsClient.ts` | HTTP client for `{tools_url}/<tool>`; counts calls against the budget and records text |
| `model.ts` | Gemini adapter (function calling, retries) behind an `AgentModel` interface |
| `agentLoop.ts` | The tool loop, followed by one final JSON answer |
| `prompts.ts` | Prompts and final-answer schemas, adapted from `paperpilot-bench/prompts/agent.md` |
| `solvers.ts` | One solver per task type, plus post-processing |
| `devAgentServer.ts` | Standalone `/health` and `/solve` server, and `handleSolve()` for reuse |

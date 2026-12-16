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

## For Member 3: adding the bench routes to server.ts

Two lines in `server.ts` add the benchmark's `GET /health` and `POST /solve` to the app:

```ts
import { mountBenchRoutes } from './server/member2/benchRoutes';
// inside startServer(), after app.use(express.json(...)) and before the vite / static catch-all:
mountBenchRoutes(app);
```

The console's Agent URL is then the app's own address, for example `http://127.0.0.1:3000`. It reads the same `.env` settings as `npm run agent:member2`. Member 2 task types go to the Member 2 solvers. `find_papers` and `citation_links` abstain (marked `unsupported` in the trace) until Member 1's solver is connected:

```ts
mountBenchRoutes(app, { member1: solveMember1Task });
// solveMember1Task(task, toolsUrl, { maxToolCalls }) returns { abstain, output, trace }
```

## For Member 1: a closed-corpus backend (optional)

`retrieveCorpusForTopic` now defaults to OpenAlex. The benchmark forbids outside APIs, and OpenAlex IDs (`W...`) aren't corpus IDs, so the scorer would count every one as a hallucinated citation. `benchToolsBackend.ts` implements your `CorpusToolBackend` against the bench tools, so you get corpus arXiv IDs without changing your code:

```ts
import { createBenchToolsBackend } from '../../server/member2/benchToolsBackend';
const bundle = await retrieveCorpusForTopic(topic, 6, createBenchToolsBackend(toolsUrl));
```

`toolsUrl` is the `tools_url` from the `/solve` request. It runs on the server only, since the bench tools aren't reachable from the browser. `server/member2/toolsClient.ts` is also free to reuse; it records everything the tools return, which helps when checking quotes or reference lists.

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
| `benchRoutes.ts` | `mountBenchRoutes(app)`: the bench routes for the main express app (Member 3) |
| `benchToolsBackend.ts` | Closed-corpus `CorpusToolBackend` for `corpusService.ts` (Member 1, optional) |

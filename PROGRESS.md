# PaperPilot: progress tracker

Last updated: 2026-12-16 · Deadline: **2026-12-18**

## Goal

Build PaperPilot, a research-paper agent, and score it with the other team's benchmark, PaperPilot-Bench.

The benchmark sends the agent one task at a time over HTTP. The agent may learn about papers only through the benchmark's four corpus tools: `search`, `read`, `list_sections` and `get_metadata`. It must answer in the benchmark's format, cite papers by arXiv ID, quote word for word, and abstain when the papers don't hold the answer.

The website (dashboard, table, citation graph, chat) is what people see. The benchmark score is what proves the agent works. Both should run on the same code.

**Links**
- Team repo: https://github.com/2ez4mii/PaperPilot3 (this repo)
- Benchmark repo: https://github.com/hi-im-pod/paperpilot-bench (clone it next to this repo)
- Leaderboard: https://claude.ai/artifact/WDm8vrjf8kRVfsn4QVM8q8
- Quick guide: the "PaperPilot-Bench Phase 3 Quick Guide" PDF from the benchmark team (not in this repo)

**Benchmark at a glance**

| | Main track | Hard track |
|---|---|---|
| Papers | 138 (2017–2023) | 95 (Jul–Oct 2026) |
| Dev / test items | 10 / 30 | 5 / 15 |

- Console: http://127.0.0.1:8765.
- The agent must expose `GET /health` and `POST /solve`.
- The quick guide uses a budget of 15 tool calls per item.
- The judge is `qwen3.5:9b` in Ollama. It scores claim support, follow-up questions and text table cells. Without it, those metrics show n/a.

## Who owns what

| Task type | Owner | Main-track dev items | Hard-track dev items |
|---|---|---|---|
| find_papers | Member 1 | 4 | 3 |
| citation_links | Member 1 | 1 | 0 |
| comparison_table | Member 2 | 1 | 1 |
| grounded_claims | Member 2 | 3 | 1 |
| followup_questions | Member 2 | 1 | 0 |
| `/health`, `/solve`, dashboard, running the benchmark | Member 3 | n/a | n/a |

## Status by member

### Member 1: paper retrieval and citation graph
**Goal:** solve `find_papers` and `citation_links` using only the corpus tools, and feed paper data to the dashboard.

- [x] Starter code exists: `src/services/corpusService.ts` (call budget, citation-edge helper).
- [x] Pushed 12/15, merged 12/16 (PR #1): OpenAlex adapter, deduplication, relevance filter.
- [x] **Keep OpenAlex out of the benchmark path** (D2): `corpusService.ts` is closed-corpus by default; OpenAlex is only passed explicitly by the web dashboard (`src/App.tsx`).
- [x] Fix the team test broken by PR #1 (I8).
- [x] Solver for `find_papers`: `server/member1/solver.ts` runs multi-phrasing search, checks abstracts via `get_metadata`, filters off-topic traps, and returns `{ ranked_ids }` (at most 10).
- [x] Solver for `citation_links`: `server/member1/solver.ts` reads each paper's References within the 15-call budget and matches arXiv IDs + normalized titles/authors, returning `{ edges }`.
- [x] Wired into `server.ts` via `mountBenchRoutes(app, { member1: solveMember1Task })`.

### Member 2: paper analysis and AI Q&A (this machine)
**Goal:** solve `comparison_table`, `grounded_claims` and `followup_questions` with Gemini, and verify every claim before it leaves the agent.

- [x] `server/member2/`: Gemini tool loop, prompts, the three solvers, quote and number checks that mirror the scorer, and a tool client that counts calls against the budget.
- [x] Standalone test agent: `npm run agent:member2` (port 8001).
- [x] `handleSolve()` ready for Member 3 to plug into `/solve`.
- [x] Fixed two `server.ts` bugs: a table-evidence check that never removed anything, and a missing check on numbers in claims.
- [x] Tests: all 17 Member 2 tests pass and the project type-checks cleanly. (The team test file fails 1 of 8 since PR #1; see I8.)
- [x] Checked against the real benchmark tools and scorer on the fixture corpus: quote match 1.0, evidence match 1.0, no invented IDs.
- [x] `GEMINI_API_KEY` is in `.env` (git-ignored).
- [x] Live Gemini run on the fixture corpus (12/15): claims pass the scorer's checks, table 3 of 4 cells, follow-ups specific. 39 requests at 6 s spacing, no rate-limit errors.
- [x] Free-tier handling: `GEMINI_MIN_INTERVAL_MS` spaces requests; 429s wait as Google asks; a used-up daily quota stops at once.
- [x] Built the real corpus in `paperpilot-bench/.venv` (138 + 95 papers, both match the published checksums) and ran all 7 Member 2 dev items (12/16). Results below.
- [x] Fixes from the first real run: the tool client strips arguments the tools don't accept and answers repeated calls from cache; tables and follow-ups get each paper's section list up front; claims read the section a search hit names; the trace lists why each claim was dropped.
- [x] `mountBenchRoutes(app)` in `server/member2/benchRoutes.ts`: two lines in `server.ts` add `/health` and `/solve`, with a slot for Member 1's solver.
- [x] `benchToolsBackend.ts`: a closed-corpus backend for Member 1's `corpusService` (optional for them).
- [x] Branch `member2-analysis` rebased onto the latest main (PR #1) with no conflicts; 4 commits, ready to push.
- [ ] Push the branch: blocked until the repo owner gives `leyla14-sha` write access (I9).
- [ ] Open a pull request into main.
- [ ] Tell Members 1 and 3 about `benchRoutes.ts` and `benchToolsBackend.ts` (see the Member 2 README).
- [ ] Once the judge runs somewhere: score claim support, follow-ups and text table cells.

#### Member 2 dev results (12/16, judge off)

Without the judge, claim support, follow-up quality and text table cells are not scored.

| Item | Track | Result |
|---|---|---|
| ct-01 table | main | 7 of 8 number and enum cells right (0.875), evidence match 0.75 |
| hct-04 table | hard | 6 of 6 right (1.0), evidence match 1.0 |
| gc-01 claims | main | 2 of 2 papers in the answer key found; quotes all match |
| gc-04 claims | main | 2 of 2 found; quotes all match |
| hgc-06 claims | hard | 2 of 3 found; quotes all match |
| gc-05 claims (trap) | main | abstained correctly (1.0) |
| fu-03 follow-ups | main | 4 single-part questions on the gaps in the answer key; needs the judge |

No invented paper IDs (hallucination rate 0). Known weak spots: one table number taken from the wrong row (REALM, 39.2 vs 40.4), clumsy text cells, long follow-up questions.

### Member 3: dashboard, integration and benchmark
**Goal:** run one app that serves the website and the benchmark's `/health` and `/solve`, then run the benchmark and collect the results.

- [x] Repo and scaffold created in AI Studio (React, Express, Gemini).
- [x] Benchmark downloaded on their machine.
- [x] Add `GET /health` and `POST /solve`: called `mountBenchRoutes(app)` in `server.ts` (ready to pass `{ member1 }` once Member 1's solver exists).
- [ ] Fix the `esbuild` version conflict in `package.json` (see I3).
- [ ] Run the benchmark (dev, then test) and keep the `preds_*.jsonl` files.
- [ ] Ask the benchmark team where to submit test predictions. The guide says "awaiting confirmation".

## Timeline

| Date | Plan | Status |
|---|---|---|
| 12/12 | Set up AI Studio and GitHub; start individual work | Done (repo and scaffold) |
| 13–14/12 | Build and connect modules | Member 2 done; Member 1 merged retrieval (PR #1) |
| 15/12 | Main features done; internal testing | Member 2 tested on the real dev items. **Behind:** Member 1 solvers and `/solve` in `server.ts` |
| 16/12 | Run the benchmark | Member 2 dev items run on both tracks. Full run needs Member 1 solvers, `mountBenchRoutes` in `server.ts`, and a judge |
| 17/12 | Review results with the benchmark team; fix and rerun | |
| 18/12 | Finalise and submit | |

## Decisions

| # | Date | Decision | Why | Status |
|---|---|---|---|---|
| D1 | 12/12 | Use Gemini through Google AI Studio as the agent model | Team plan | Agreed |
| D2 | 12/15 | No OpenAlex or other outside APIs in anything the benchmark runs | Benchmark rule 1: "closed corpus … no outside APIs" | **Needs team confirmation** |
| D3 | 12/15 | Member 2 tests with its own `/solve` server until Member 3's is ready | So Member 2 isn't blocked | Done |
| D4 | 12/15 | Member 2 parts are checked in code, not only in the prompt (IDs, quotes, numbers) | The scorer zeroes unverifiable claims | Done |
| D5 | 12/15 | No global installs on the Member 2 machine; packages go only in project folders or venvs | Member 2's preference | In effect |
| D6 | 12/15 | No local Ollama on the Member 2 machine; run the judge in Docker or on a teammate's machine | Member 2's preference; the RTX 2060 (6 GB) is smaller than the 6.6 GB judge model | Open: who runs the judge? |
| D7 | 12/15 | API keys go only in `.env`, never in `.env.example` or any committed file | `.env.example` is tracked by git; `.env` is ignored | In effect |
| D8 | 12/18 | Keep `gemini-3.5-flash-lite` as default model after testing `gemini-4-hydrogen` | `gemini-4-hydrogen` was significantly slower per call (~3 min on a single synthesis call) and tighter on free-tier limits; `gemini-3.5-flash-lite` delivers 0.83–0.87 macro average with 0% hallucinations and reliable throughput | In effect |

## Open issues

- **I1.** ~~No live Gemini run yet.~~ Resolved 12/15: live run works.
- **I2.** ~~Model name unconfirmed.~~ Resolved 12/15: `gemini-3.5-flash-lite` answers.
- **I3.** `npm install` fails without `--legacy-peer-deps`. The pinned `esbuild` 0.25 conflicts with the `^0.27` or `^0.28` that `vite` 8 asks for.
- **I4.** The Docker engine returned "Internal Server Error" on 12/15 even with Docker Desktop open. Try restarting Docker Desktop.
- **I5.** `npm install` created `package-lock.json`, which wasn't in the repo. Decide whether to commit it.
- **I6.** The benchmark's channel for submitting test predictions is unconfirmed.
- **I7.** Rule: tune on dev only. Do not open `gold/test_gold.jsonl`.
- **I8.** ~~Since PR #1, `src/utils/paperpilotUtils.test.ts` fails 1 of 8.~~ Resolved 12/16: test now uses an explicit offline empty backend and verifies title deduplication without hitting the network.
- **I9.** No write access to `2ez4mii/PaperPilot3` yet. Waiting for the owner to add `leyla14-sha` as a collaborator.

# PaperPilot

## Local Setup

### Prerequisites
- Node.js 20+ and npm
- A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey)

### 1. Clone and Branch
```bash
git clone <your-repo-url>
cd <repo-folder>
git checkout -b <your-branch-name>
```
If you cannot push yet, authenticate git with `gh auth login`.

### 2. Install Dependencies
```bash
npm install
```
**Windows troubleshooting:** If `npm run dev` throws `Cannot find native binding` / `rolldown` errors, delete `node_modules` and `package-lock.json` and reinstall:
```powershell
Remove-Item -Recurse -Force node_modules, package-lock.json
npm install
```

### 3. Configure Environment Variables
Copy `.env.example` to `.env` in the repository root:
```env
GEMINI_API_KEY="YOUR_GEMINI_API_KEY"
APP_URL="http://localhost:3000"
GEMINI_MODEL="gemini-3.5-flash-lite"
GEMINI_MIN_INTERVAL_MS="6000"
```

### 4. Start the Local Server
```bash
npm run dev
```
Open `http://localhost:3000` in your browser. The server hosts both the web app and the benchmark agent routes (`/health` and `/solve`).

### 5. Useful Commands
```bash
# Run TypeScript typecheck
npm run lint

# Run Member 2 unit tests
npm run test:member2

# Run all offline unit tests (Member 1, Member 2, and UI utilities)
npx tsx --test server/member1/solver.test.ts server/member2/member2.test.ts src/utils/paperpilotUtils.test.ts

# Build for production
npm run build
```

---

## Running PaperPilot-Bench (Local Setup & Ollama Judge)

### 1. Prerequisites
- **Python 3.11+** and ~2 GB free disk space for the benchmark corpora.
- **Node.js / npm** for the main PaperPilot server.
- A valid `GEMINI_API_KEY` in the PaperPilot `.env` file:
  ```env
  GEMINI_API_KEY="YOUR_GEMINI_API_KEY"
  GEMINI_MODEL="gemini-3.5-flash-lite"
  GEMINI_MIN_INTERVAL_MS="6000"
  ```
- **(Optional)** [Ollama](https://ollama.com/download) + ~6.6 GB free disk space for the `qwen3.5:9b` judge model.

### 2. One-Time Setup for PaperPilot-Bench
Run these commands in **Windows PowerShell** (outside the PaperPilot repo):
```powershell
git clone https://github.com/hi-im-pod/paperpilot-bench
cd paperpilot-bench
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```
- `setup.ps1` downloads arXiv PDFs at 3-second intervals (~15 minutes total) and verifies checksums for both the 138-paper main corpus and the 95-paper hard corpus.
- Minor MuPDF color-space warnings during PDF text extraction are normal and can be ignored.
- **macOS / Linux:** Run `bash scripts/setup.sh` instead of the PowerShell script.

### 3. Starting Both Servers (Two Terminals)
Both servers must run simultaneously in separate terminals.

**Terminal 1 — PaperPilot Agent** (inside the PaperPilot repo):
```powershell
npm run dev
```
Listens on `http://127.0.0.1:3000`. Verify it is up and responding with `200 OK` JSON:
```powershell
curl http://127.0.0.1:3000/health
```
*(Standalone fallback: `npm run agent:member2` runs the Member 2 agent by itself on port `8001`.)*

**Terminal 2 — Benchmark Console** (inside `paperpilot-bench`):
```powershell
.venv\Scripts\python app\server.py --open
```
Listens on `http://127.0.0.1:8765`. Always use `127.0.0.1` instead of `localhost` on Windows to avoid IPv6 resolution delays/failures.

### 4. Setting Up the Ollama Judge (Optional for Scoring Claim Support & Follow-Ups)
- **Without a judge:** Deterministic metrics (`find_papers`, numeric/enum `comparison_table` cells, `citation_links`, and `traps`) score automatically.
- **With the judge:** `grounded_claims`, `followup_questions`, and short-text comparison table cells require the local `qwen3.5:9b` judge.

To enable the local Ollama judge:
1. Install Ollama from [https://ollama.com/download](https://ollama.com/download) (runs in the background on `http://localhost:11434`).
2. Pull the pinned judge model (~6.6 GB):
   ```powershell
   ollama pull qwen3.5:9b
   ```
3. Verify the model is installed:
   ```powershell
   ollama list
   ```
4. Refresh `http://127.0.0.1:8765` (or restart `app\server.py`) and select `qwen3.5:9b` from the **Judge** dropdown.

**Docker alternative (no native Ollama install):**
```powershell
# NVIDIA GPU
docker compose -f compose.yaml -f compose.gpu.yaml up --build

# CPU only
docker compose up --build
```

### 5. Console Settings & Running Splits
Configure these settings in the benchmark console (`http://127.0.0.1:8765`) before clicking **Check** and **Run**:
- **Agent URL:** `http://127.0.0.1:3000` *(use `http://host.docker.internal:3000` if running the bench inside Docker)*
- **Tool calls per item:** `15`
- **Items at once (workers):** `1` *(avoids Gemini free-tier 429/503 rate-limit spikes)*
- **Seconds per item timeout:** `600` *(allows automatic 503 retries to complete)*

**Evaluation rules:**
- Tune prompts and code **only** on `dev` and `hard_dev`.
- Never inspect `gold/test_gold.jsonl` or `gold/hard/test_gold.jsonl`.
- After running `test` and `hard_test`, click **Download predictions** to save the `preds_*.jsonl` files.

### 6. Re-Scoring Saved Predictions via CLI
Score saved `preds.jsonl` files once Ollama is available without re-running Gemini:
```powershell
.venv\Scripts\python scoring\score.py --tasks tasks\test.jsonl --gold gold\test_gold.jsonl --preds preds.jsonl --judge ollama:qwen3.5:9b
```

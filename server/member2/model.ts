/**
 * Member 2: the model behind the agent.
 *
 * AgentModel is a small interface so the tool loop can run against Gemini in production
 * and against a scripted fake in tests (no API key or network needed).
 */

import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Content,
  type FunctionCall,
  type FunctionDeclaration,
} from '@google/genai';

export interface ModelTurn {
  /** The model's message, appended to history as-is (keeps Gemini thought signatures). */
  content: Content;
  functionCalls: FunctionCall[];
  /** Visible text, without thought parts. */
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export interface GenerateArgs {
  system: string;
  contents: Content[];
  tools?: FunctionDeclaration[];
  /** Declared but not callable: lets a final JSON turn follow a history that has tool calls. */
  toolsDisabled?: boolean;
  jsonSchema?: unknown;
}

export interface AgentModel {
  readonly name: string;
  generate(args: GenerateArgs): Promise<ModelTurn>;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRetryable(err: unknown): boolean {
  return /\b(429|500|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|deadline/i.test(errorText(err));
}

/** A per-day quota won't recover by waiting a few seconds, so don't burn retries on it. */
export function isDailyQuota(err: unknown): boolean {
  return /PerDay|per day|daily/i.test(errorText(err));
}

/** Server-suggested wait from a 429 body, e.g. "retryDelay": "37s". */
export function retryDelayMs(err: unknown): number | null {
  const m = errorText(err).match(/retryDelay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)s/i);
  return m ? Math.ceil(Number(m[1]) * 1000) : null;
}

/**
 * Spaces out requests across the whole process (all items share one free-tier quota).
 * GEMINI_MIN_INTERVAL_MS sets the gap; e.g. 6000 keeps you at or under 10 requests/minute.
 */
let nextSlot = 0;
async function waitForSlot(minIntervalMs: number): Promise<void> {
  if (minIntervalMs <= 0) return;
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + minIntervalMs;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

export function createGeminiModel(opts: {
  apiKey: string;
  model?: string;
  temperature?: number;
  minIntervalMs?: number;
}): AgentModel {
  const ai = new GoogleGenAI({ apiKey: opts.apiKey });
  const model = opts.model || DEFAULT_GEMINI_MODEL;
  const minIntervalMs = opts.minIntervalMs ?? 0;

  return {
    name: `gemini:${model}`,
    async generate({ system, contents, tools, toolsDisabled, jsonSchema }: GenerateArgs): Promise<ModelTurn> {
      const config = {
        systemInstruction: system,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(tools && tools.length > 0 ? { tools: [{ functionDeclarations: tools }] } : {}),
        ...(tools && toolsDisabled
          ? { toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } }
          : {}),
        ...(jsonSchema ? { responseMimeType: 'application/json', responseJsonSchema: jsonSchema } : {}),
      };

      let lastErr: unknown;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await waitForSlot(minIntervalMs);
          const res = await ai.models.generateContent({ model, contents, config });
          const parts = res.candidates?.[0]?.content?.parts ?? [];
          const text = parts
            .filter((p) => typeof p.text === 'string' && !p.thought)
            .map((p) => p.text)
            .join('');
          return {
            content: { role: 'model', parts },
            functionCalls: parts.filter((p) => p.functionCall).map((p) => p.functionCall as FunctionCall),
            text,
            inputTokens: res.usageMetadata?.promptTokenCount ?? 0,
            outputTokens:
              (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0),
          };
        } catch (err) {
          lastErr = err;
          if (!isRetryable(err) || isDailyQuota(err) || attempt === 3) break;
          const wait = Math.min(retryDelayMs(err) ?? 2000 * 2 ** attempt, 90_000);
          console.warn(`[gemini] ${errorText(err).slice(0, 120)}; retrying in ${Math.round(wait / 1000)}s`);
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    },
  };
}

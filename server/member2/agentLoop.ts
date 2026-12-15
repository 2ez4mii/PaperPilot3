/**
 * Member 2: the tool-use loop.
 *
 * The model calls the corpus tools until it stops asking or the budget runs out, then
 * gives one final JSON answer (with a response schema when the API accepts it).
 */

import type { Content, FunctionDeclaration, Part } from '@google/genai';
import type { AgentModel } from './model';
import type { BenchToolsClient } from './toolsClient';

export const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'search',
    description:
      "Search the paper library. BM25 over ~300-word chunks of every section except References, plus each paper's title and abstract. Returns up to k hits as a JSON list of {paper_id, title, section, snippet, score}.",
    parametersJsonSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or a short natural-language query.' },
        k: { type: 'integer', description: 'Number of hits to return (default 10).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read',
    description:
      "Read a paper's text. With a section name, returns that section ('Results' finds '4 Results'). Without a section, returns the whole paper (often 50k+ tokens), so prefer list_sections and one section at a time.",
    parametersJsonSchema: {
      type: 'object',
      properties: {
        paper_id: { type: 'string', description: 'Corpus paper ID, a bare arXiv number such as 2210.03629.' },
        section: { type: 'string', description: 'Section name from list_sections.' },
      },
      required: ['paper_id'],
    },
  },
  {
    name: 'list_sections',
    description: "List a paper's section names, in order.",
    parametersJsonSchema: {
      type: 'object',
      properties: { paper_id: { type: 'string' } },
      required: ['paper_id'],
    },
  },
  {
    name: 'get_metadata',
    description: "A paper's title, authors, year and abstract.",
    parametersJsonSchema: {
      type: 'object',
      properties: { paper_id: { type: 'string' } },
      required: ['paper_id'],
    },
  },
];

export interface LoopResult {
  final: Record<string, unknown> | null;
  rawFinalText: string;
  modelTurns: number;
  inputTokens: number;
  outputTokens: number;
  parseError: boolean;
}

/** Parses the first JSON object in a model reply, tolerating code fences and stray text. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  if (start < 0) return null;
  for (let end = cleaned.lastIndexOf('}'); end > start; end = cleaned.lastIndexOf('}', end - 1)) {
    try {
      const value = JSON.parse(cleaned.slice(start, end + 1));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // try a shorter span
    }
  }
  return null;
}

function appendUserParts(contents: Content[], parts: Part[]): void {
  const last = contents[contents.length - 1];
  if (last && last.role === 'user') {
    last.parts = [...(last.parts ?? []), ...parts];
  } else {
    contents.push({ role: 'user', parts });
  }
}

export async function runToolLoop(opts: {
  model: AgentModel;
  tools: BenchToolsClient;
  system: string;
  userPrompt: string;
  finalInstruction: string;
  finalSchema: unknown;
  /** Hard stop on model turns, separate from the tool budget, so a stuck model can't spin. */
  maxModelTurns?: number;
}): Promise<LoopResult> {
  const { model, tools, system, finalInstruction, finalSchema } = opts;
  const maxTurns = opts.maxModelTurns ?? 30;
  const contents: Content[] = [{ role: 'user', parts: [{ text: opts.userPrompt }] }];
  let inputTokens = 0;
  let outputTokens = 0;
  let modelTurns = 0;
  let lastText = '';

  while (modelTurns < maxTurns && !tools.budgetExhausted) {
    const turn = await model.generate({ system, contents, tools: TOOL_DECLARATIONS });
    modelTurns += 1;
    inputTokens += turn.inputTokens;
    outputTokens += turn.outputTokens;
    contents.push(turn.content);
    lastText = turn.text;
    if (turn.functionCalls.length === 0) break;

    const responses: Part[] = [];
    for (const call of turn.functionCalls) {
      const outcome = await tools.call(call.name ?? '', call.args);
      responses.push({
        functionResponse: {
          id: call.id,
          name: call.name,
          response: outcome.ok ? { output: outcome.text } : { error: outcome.text },
        },
      });
    }
    const left = tools.budgetLeft;
    if (left !== null && left <= 2) {
      responses.push({ text: `Tool budget left: ${left} call(s). Plan your final answer.` });
    }
    appendUserParts(contents, responses);
  }

  // The model may already have answered in plain JSON.
  const early = parseJsonObject(lastText);
  if (early && ('abstain' in early || Object.keys(early).length > 1)) {
    return { final: early, rawFinalText: lastText, modelTurns, inputTokens, outputTokens, parseError: false };
  }

  appendUserParts(contents, [{ text: finalInstruction }]);
  let finalText = '';
  try {
    const turn = await model.generate({
      system,
      contents,
      tools: TOOL_DECLARATIONS,
      toolsDisabled: true,
      jsonSchema: finalSchema,
    });
    modelTurns += 1;
    inputTokens += turn.inputTokens;
    outputTokens += turn.outputTokens;
    finalText = turn.text;
  } catch {
    // Some models reject a response schema together with tool history; ask for plain JSON.
    const turn = await model.generate({ system, contents, tools: TOOL_DECLARATIONS, toolsDisabled: true });
    modelTurns += 1;
    inputTokens += turn.inputTokens;
    outputTokens += turn.outputTokens;
    finalText = turn.text;
  }

  const final = parseJsonObject(finalText);
  return { final, rawFinalText: finalText, modelTurns, inputTokens, outputTokens, parseError: final === null };
}

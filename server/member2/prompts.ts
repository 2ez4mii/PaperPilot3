/**
 * Member 2: prompts and final-answer schemas for the three Member 2 task types.
 *
 * Adapted from paperpilot-bench/prompts/agent.md (the benchmark's reference prompt,
 * shared as a starting point), with the scoring rules made explicit.
 */

import type { ComparisonColumn } from '../../src/types/paperpilot';

export const SYSTEM_PROMPT = `You are PaperPilot, a research assistant working inside a closed library of research papers.
Every paper has an ID, which is its bare arXiv number (for example 2210.03629).

You can only learn about papers through these tools:
- search(query, k): find passages that match a query
- read(paper_id, section): read one section, or the whole paper if section is omitted
- list_sections(paper_id): see a paper's section names
- get_metadata(paper_id): title, authors, year, abstract

Rules:
1. Use only what the tools return. Do not rely on memory of papers. A paper you remember
   may not be in the library, and its numbers may differ from what you recall.
2. Refer to papers only by IDs that the tools returned. Never make up an ID.
3. When you quote, copy the words exactly from text a tool returned, at least one full
   sentence or clause (6+ words). Never quote a paper's title or author list.
4. Every number you state must appear in the quote you give for it.
5. If the library does not contain what the task asks for, abstain. Abstaining is a
   correct answer when nothing relevant exists. Guessing is not.
6. Stay within the tool budget. Read specific sections rather than whole papers.`;

function budgetLine(budget: number | null): string {
  return budget === null
    ? 'You have no fixed tool-call limit, but be efficient.'
    : `You have ${budget} tool calls for this task. Plan them.`;
}

function columnLine(c: ComparisonColumn): string {
  const extra = c.allowed?.length ? `allowed: ${c.allowed.join(' | ')}` : c.unit ? `unit: ${c.unit}` : '';
  return `- ${c.name} | ${c.type} | ${extra} | setting: ${c.setting ?? '(none given)'}`;
}

export function comparisonTablePrompt(
  input: { topic: string; paper_ids: string[] | null; columns: ComparisonColumn[] },
  budget: number | null,
): string {
  const papers = input.paper_ids?.length
    ? input.paper_ids.join(', ')
    : 'Not given. Find the relevant papers yourself with search (at most 6).';
  return `Task: comparison table.
Topic: ${input.topic}
Papers: ${papers}
Columns (name | type | unit or allowed values | setting):
${input.columns.map(columnLine).join('\n')}

${budgetLine(budget)}
Suggested plan: for each paper, call list_sections, then read the section most likely to hold
the numbers (results, experiments, evaluation, or a table). Read the method section for
enum or text columns about how the method works. Use search with the dataset or metric name
to jump to the right passage.

Fill one row per paper. Use the exact setting given for each column: the same dataset,
model, split and metric. If a paper reports several numbers, pick the one that matches the
setting. Write numbers as plain numbers in the stated unit, with no "%" or "±". For enum
columns, use one of the allowed values exactly. If a paper does not report a value for that
setting, write NOT_REPORTED. For every cell other than NOT_REPORTED, give the exact sentence
or table line from the paper that contains the value.`;
}

export function groundedClaimsPrompt(input: { question: string }, budget: number | null): string {
  return `Task: grounded claims.
Question: ${input.question}

${budgetLine(budget)}
Suggested plan: search with two or three different phrasings, then read the most relevant
sections of the strongest papers. Quote only from text you received.

Answer using only the library. Write a short answer (2-5 sentences), then list the claims it
rests on, most important first, at most 10. Each claim needs the ID of the paper it comes from
and an exact quote from that paper that supports it. Draw on several papers when more than one
is relevant. Every number in a claim must appear in its quote. If the library has nothing on
this question, abstain.`;
}

export function followupQuestionsPrompt(
  input: { topic: string; paper_ids: string[] },
  budget: number | null,
): string {
  return `Task: follow-up research questions.
Topic: ${input.topic}
Papers: ${input.paper_ids.join(', ')}

${budgetLine(budget)}
Suggested plan: list_sections for each paper, then read its limitations, discussion,
conclusion or future-work section. Use search to check that a question is not already
answered by another paper in the library.

Propose 3 to 5 research questions a researcher should look at next. Each question must:
- ask exactly ONE thing (one question mark, no "and how/why/what" second part);
- be specific: name the method, setting, dataset or measurement;
- come from a gap these papers state or clearly imply;
- not already be answered by a paper in the library.

A follow-up question asks about something the papers did NOT test or explain. Never ask for a
value or finding the papers already report (bad: "What is the attack success rate of 88.0% on
X?"). Instead ask what happens outside what they measured: other models, datasets or settings,
failure cases, cost, robustness to a defense, or a cause the paper leaves open
(good: "Does the 88.0% attack success rate hold against models fine-tuned with adversarial training?").`;
}

export const FINAL_INSTRUCTION =
  'Stop calling tools. Give your final answer now as one JSON object that matches the required format. ' +
  'If the library does not support an answer, set "abstain": true and give a one-sentence "reason".';

const abstainFields = {
  abstain: { type: 'boolean', description: 'true only if the library does not contain the answer' },
  reason: { type: 'string', description: 'one sentence, used only when abstaining' },
};

export const COMPARISON_TABLE_SCHEMA = {
  type: 'object',
  properties: {
    ...abstainFields,
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          paper_id: { type: 'string' },
          cells: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                column: { type: 'string' },
                value: { type: 'string', description: 'plain number, allowed enum value, short text, or NOT_REPORTED' },
                evidence: { type: 'string', description: 'verbatim sentence or table line containing the value; empty for NOT_REPORTED' },
              },
              required: ['column', 'value', 'evidence'],
            },
          },
        },
        required: ['paper_id', 'cells'],
      },
    },
  },
  required: ['abstain', 'rows'],
};

export const GROUNDED_CLAIMS_SCHEMA = {
  type: 'object',
  properties: {
    ...abstainFields,
    answer: { type: 'string' },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          paper_id: { type: 'string' },
          quote: { type: 'string', description: 'verbatim, at least 6 words, copied from tool output' },
        },
        required: ['text', 'paper_id', 'quote'],
      },
    },
  },
  required: ['abstain', 'answer', 'claims'],
};

export const FOLLOWUP_QUESTIONS_SCHEMA = {
  type: 'object',
  properties: {
    ...abstainFields,
    questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['abstain', 'questions'],
};

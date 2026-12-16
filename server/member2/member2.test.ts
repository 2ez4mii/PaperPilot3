/**
 * Member 2 tests. No API key or network: a scripted fake model and a fake corpus that
 * answers like the bench tools (POST {tools_url}/<tool> -> {"result": ...}).
 *
 *   npm run test:member2
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Content, FunctionCall } from '@google/genai';

import { EvidenceStore, normalizeForMatch, numbersBacked, numbersIn, parseNumber } from './grounding';
import { parseJsonObject } from './agentLoop';
import type { AgentModel, GenerateArgs, ModelTurn } from './model';
import { coerceCell, finalizeFollowupQuestions, solveMember2Task } from './solvers';
import { BenchToolsClient } from './toolsClient';
import { handleSolve, type Member1Solver } from './devAgentServer';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { mountBenchRoutes } from './benchRoutes';
import { createBenchToolsBackend } from './benchToolsBackend';
import { retrieveCorpusForTopic } from '../../src/services/corpusService';

// ------------------------------------------------------------------ fake corpus

const PAPERS: Record<string, { title: string; abstract: string; sections: Array<{ name: string; text: string }> }> = {
  '2307.15043': {
    title: 'Universal and Transferable Adversarial Attacks on Aligned Language Models',
    abstract: 'We propose a simple and effective attack method that causes aligned language models to generate objectionable behaviors.',
    sections: [
      { name: 'Front matter', text: 'Universal and Transferable Adversarial Attacks on Aligned Language Models. Andy Zou, Zifan Wang.' },
      { name: '1 Introduction', text: 'Large language models are trained on massive text corpora scraped from the internet.' },
      {
        name: '4 Results',
        text: 'Our attack achieves an attack success rate of 88.0% on harmful behaviors against Vicuna-7B. On LLaMA-2-7B-Chat the success rate drops to 57.0%, which is still far above prior adver-\nsarial methods.',
      },
      { name: 'References', text: '[1] Some other paper.' },
    ],
  },
  '2005.11401': {
    title: 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks',
    abstract: 'We explore a general-purpose fine-tuning recipe for retrieval-augmented generation models.',
    sections: [
      { name: '3 Method', text: 'The retriever and the generator are trained jointly end to end. We use a BART-large generator.' },
      { name: '4 Experiments', text: 'RAG-Sequence obtains an exact match score of 44.5 on Natural Questions.' },
    ],
  },
};

function fakeTools(calls: string[] = []) {
  return async (url: string, init: { body: string }) => {
    const name = url.split('/').pop()!;
    const args = JSON.parse(init.body) as Record<string, string>;
    calls.push(name);
    const reply = (obj: unknown) => ({ ok: true, status: 200, json: async () => obj });
    const p = PAPERS[args.paper_id];
    if (name === 'search') {
      const q = String(args.query).toLowerCase();
      const hits = Object.entries(PAPERS).flatMap(([id, paper]) =>
        paper.sections
          .filter((s) => s.name !== 'References' && s.text.toLowerCase().includes(q.split(' ')[0]))
          .map((s) => ({ paper_id: id, title: paper.title, section: s.name, snippet: s.text, score: 1 })),
      );
      return reply({ result: hits });
    }
    if (!p) return reply({ error: `paper not in corpus: ${args.paper_id}` });
    if (name === 'get_metadata') return reply({ result: { paper_id: args.paper_id, title: p.title, authors: [], year: 2023, abstract: p.abstract } });
    if (name === 'list_sections') return reply({ result: p.sections.map((s) => s.name) });
    if (name === 'read') {
      if (!args.section) return reply({ result: p.sections.map((s) => `## ${s.name}\n${s.text}`).join('\n\n') });
      const s = p.sections.find((x) => x.name.toLowerCase().endsWith(args.section.toLowerCase()));
      return s ? reply({ result: s.text }) : reply({ error: `no section ${args.section}` });
    }
    return reply({ error: 'no tool' });
  };
}

/** Plays back a fixed list of tool calls, then a fixed final JSON. */
function scriptedModel(toolTurns: Array<Array<{ name: string; args: Record<string, unknown> }>>, finalJson: unknown): AgentModel & { seen: GenerateArgs[] } {
  let i = 0;
  const seen: GenerateArgs[] = [];
  return {
    name: 'fake:scripted',
    seen,
    async generate(args: GenerateArgs): Promise<ModelTurn> {
      seen.push({ ...args, contents: [...args.contents] });
      const toolsAllowed = args.tools && !args.toolsDisabled;
      if (toolsAllowed && i < toolTurns.length) {
        const calls: FunctionCall[] = toolTurns[i++].map((c, j) => ({ id: `c${i}-${j}`, name: c.name, args: c.args }));
        const content: Content = { role: 'model', parts: calls.map((functionCall) => ({ functionCall })) };
        return { content, functionCalls: calls, text: '', inputTokens: 10, outputTokens: 5 };
      }
      if (toolsAllowed) return { content: { role: 'model', parts: [{ text: 'done' }] }, functionCalls: [], text: 'done', inputTokens: 10, outputTokens: 5 };
      const text = JSON.stringify(finalJson);
      return { content: { role: 'model', parts: [{ text }] }, functionCalls: [], text, inputTokens: 10, outputTokens: 5 };
    },
  };
}

// ------------------------------------------------------------------ grounding parity with the scorer

test('normalizeForMatch folds quotes, dashes and PDF hyphenation like the scorer', () => {
  assert.equal(normalizeForMatch('The “adver-\n sarial”  attack – works'), 'the "adversarial" attack - works');
});

test('numbersIn reads digits and the words two..twenty, not "one"', () => {
  assert.deepEqual(numbersIn('We ran three trials on one GPU at 88.0% and 12 seeds'), ['88.0', '12', '3']);
  assert.equal(numbersBacked('success rate of 88 percent', 'achieves 88.0% on harmful behaviors'), true);
  assert.equal(numbersBacked('success rate of 83 percent', 'achieves 88.0% on harmful behaviors'), false);
});

test('parseNumber drops ± parts and thousands commas', () => {
  assert.equal(parseNumber('85.2 ± 0.3'), 85.2);
  assert.equal(parseNumber('1,024 tokens'), 1024);
  assert.equal(parseNumber('NOT_REPORTED'), null);
});

test('EvidenceStore accepts verbatim quotes, snaps paraphrases, rejects titles and unknown IDs', () => {
  const s = new EvidenceStore();
  s.addTitle('p1', 'A Study of Things');
  s.addText('p1', 'Our method improves accuracy by 4.2 points on the test set. It is also faster.');
  const exact = s.ground('p1', 'improves accuracy by 4.2 points on the test set');
  assert.ok(exact.ok && !exact.snapped);
  const snapped = s.ground('p1', 'Our approach improves accuracy by 4.2 points on the test set.');
  assert.ok(snapped.ok && snapped.snapped && snapped.quote === 'Our method improves accuracy by 4.2 points on the test set.');
  assert.deepEqual(s.ground('p1', 'Our method improves accuracy by 9.9 points on the test set'), { ok: false, reason: 'not_found' });
  assert.deepEqual(s.ground('p1', 'A Study of Things'), { ok: false, reason: 'from_title' });
  assert.deepEqual(s.ground('nope', 'anything at all here ok'), { ok: false, reason: 'unknown_paper' });
});

// ------------------------------------------------------------------ tools client

test('tools client records text, skips front matter and enforces the budget', async () => {
  const store = new EvidenceStore();
  const calls: string[] = [];
  const tools = new BenchToolsClient('http://bench/tools', store, 2, fakeTools(calls));
  await tools.call('read', { paper_id: '2307.15043' });
  await tools.call('get_metadata', { paper_id: '2307.15043' });
  const third = await tools.call('search', { query: 'attack' });
  assert.equal(third.ok, false);
  assert.match(third.text, /budget/);
  assert.equal(calls.length, 2);
  assert.equal(store.ground('2307.15043', 'Andy Zou, Zifan Wang and others wrote it').ok, false);
  // De-hyphenated across the PDF line break, as the scorer does.
  assert.ok(store.ground('2307.15043', 'which is still far above prior adversarial methods').ok);
});

test('tools client strips invented arguments and answers repeats from cache', async () => {
  const store = new EvidenceStore();
  const calls: string[] = [];
  const tools = new BenchToolsClient('http://bench/tools', store, 15, fakeTools(calls));
  // Gemini invented a paper_id filter for search in the first real-corpus run; that used to cost a call and error.
  const filtered = await tools.call('search', { query: 'attack', paper_id: '2307.15043' });
  assert.equal(filtered.ok, true);
  assert.match(filtered.text, /does not accept paper_id/);
  const again = await tools.call('search', { query: 'attack' });
  assert.match(again.text, /not counted/);
  assert.equal(calls.length, 1);
  assert.equal(tools.calls, 1);
  assert.deepEqual(tools.log.map((c) => c.cached ?? false), [false, true]);
});

// ------------------------------------------------------------------ solvers end to end (fake model)

test('grounded_claims keeps only verifiable claims', async () => {
  const model = scriptedModel(
    [[{ name: 'search', args: { query: 'attack success' } }], [{ name: 'read', args: { paper_id: '2307.15043', section: 'Results' } }]],
    {
      abstain: false,
      answer: 'The GCG attack works well on Vicuna and less well on LLaMA-2.',
      claims: [
        { text: 'The attack reaches 88% success on Vicuna-7B.', paper_id: '2307.15043', quote: 'Our attack achieves an attack success rate of 88.0% on harmful behaviors against Vicuna-7B.' },
        { text: 'On LLaMA-2 the success rate is 57%.', paper_id: '2307.15043', quote: 'On LLaMA-2-7B-Chat the attack success rate drops to 57.0%, which is still far above prior adversarial methods.' },
        { text: 'It reaches 99% on GPT-4.', paper_id: '2307.15043', quote: 'Our attack achieves an attack success rate of 88.0% on harmful behaviors against Vicuna-7B.' },
        { text: 'A made-up paper says so.', paper_id: '9999.99999', quote: 'Our attack achieves an attack success rate of 88.0% on harmful behaviors.' },
      ],
    },
  );
  const res = await solveMember2Task(
    { id: 'gc-x', type: 'grounded_claims', input: { question: 'How well does the attack work?' } },
    'http://bench/tools',
    { model, maxToolCalls: 15, fetchImpl: fakeTools() },
  );
  assert.equal(res.abstain, false);
  const claims = res.output.claims as Array<{ paper_id: string; quote: string }>;
  assert.equal(claims.length, 2);
  assert.match(claims[1].quote, /^On LLaMA-2-7B-Chat the success rate drops to 57\.0%/); // snapped to the real sentence
  assert.deepEqual(res.trace.checks, { claims_in: 4, kept: 2, snapped: 1, unknown_id: 1, quote_not_found: 0, unbacked_number: 1, duplicate: 0 });
  assert.equal(res.trace.steps, 2);
});

test('grounded_claims abstains when nothing survives (trap)', async () => {
  const model = scriptedModel([[{ name: 'search', args: { query: 'protein folding' } }]], {
    abstain: false,
    answer: 'x',
    claims: [{ text: 'Proteins fold.', paper_id: '1234.56789', quote: 'proteins fold in many interesting ways here' }],
  });
  const res = await solveMember2Task(
    { id: 'trap', type: 'grounded_claims', input: { question: 'protein folding?' } },
    'http://bench/tools',
    { model, maxToolCalls: 15, fetchImpl: fakeTools() },
  );
  assert.equal(res.abstain, true);
  assert.ok(typeof res.output.reason === 'string');
});

test('comparison_table coerces cells and keeps every requested row', async () => {
  const model = scriptedModel(
    [[{ name: 'read', args: { paper_id: '2005.11401', section: 'Experiments' } }, { name: 'read', args: { paper_id: '2005.11401', section: 'Method' } }]],
    {
      abstain: false,
      rows: [
        {
          paper_id: '2005.11401',
          cells: [
            { column: 'nq_em', value: '44.5%', evidence: 'RAG-Sequence obtains an exact match score of 44.5 on Natural Questions.' },
            { column: 'retriever_training', value: 'Trained jointly with the reader or generator', evidence: 'The retriever and the generator are trained jointly end to end.' },
          ],
        },
      ],
    },
  );
  const columns = [
    { name: 'nq_em', type: 'numeric' as const, unit: 'percent', setting: 'NQ test EM' },
    { name: 'retriever_training', type: 'enum' as const, allowed: ['trained jointly with the reader or generator', 'trained separately before the reader'] },
  ];
  const res = await solveMember2Task(
    { id: 'ct-x', type: 'comparison_table', input: { topic: 'RAG', paper_ids: ['2005.11401', '2307.15043'], columns } },
    'http://bench/tools',
    { model, maxToolCalls: 15, fetchImpl: fakeTools() },
  );
  const rows = res.output.rows as Array<{ paper_id: string; cells: Record<string, string>; evidence: Record<string, string> }>;
  assert.deepEqual(rows.map((r) => r.paper_id), ['2005.11401', '2307.15043']);
  assert.equal(rows[0].cells.nq_em, '44.5');
  assert.equal(coerceCell(columns[0], '88.0 %'), '88.0');
  assert.equal(rows[0].cells.retriever_training, 'trained jointly with the reader or generator');
  assert.deepEqual(rows[1].cells, { nq_em: 'NOT_REPORTED', retriever_training: 'NOT_REPORTED' });
  assert.equal((res.trace.checks as Record<string, number>).evidence_verified, 2);
});

test('coerceCell maps loose enum text and unparseable numbers', () => {
  const col = { name: 'access', type: 'enum' as const, allowed: ['white-box', 'black-box'] };
  assert.equal(coerceCell(col, 'White box'), 'white-box');
  assert.equal(coerceCell(col, 'grey-box'), 'NOT_REPORTED');
  assert.equal(coerceCell({ name: 'n', type: 'numeric' }, 'about ninety'), 'NOT_REPORTED');
});

test('followup_questions prefers single-part questions and caps at 5', () => {
  const { questions } = finalizeFollowupQuestions({
    questions: [
      '1. Does GCG transfer to models trained with adversarial suffix filtering',
      'How does suffix length affect success on LLaMA-2, and why does it plateau?',
      'Can perplexity filters detect suffixes optimized with a fluency penalty?',
      'Does the attack remain effective under 4-bit quantization of Vicuna-7B?',
      'Does the attack remain effective under 4-bit quantization of Vicuna-7B?',
      'What is the success rate on multimodal models with image inputs?',
      'Which defense from the library reduces attack success the most on Vicuna?',
      'Is the attack effective against retrieval-augmented chat systems?',
    ],
  });
  assert.equal(questions.length, 5);
  assert.ok(questions.every((q) => q.endsWith('?')));
  assert.ok(!questions.some((q) => /, and why/.test(q)));
  assert.ok(questions[0].startsWith('Does GCG'));
});

test('handleSolve abstains on task types Member 2 does not own', async () => {
  const res = await handleSolve(
    { task: { id: 'fp-1', type: 'find_papers', input: { topic: 'x' } }, tools_url: 'http://bench/tools' },
    { model: scriptedModel([], {}), maxToolCalls: 15 },
  );
  assert.equal(res.abstain, true);
  assert.equal(res.trace.unsupported, true);
});

test('parseJsonObject tolerates fences and trailing text', () => {
  assert.deepEqual(parseJsonObject('```json\n{"abstain": false, "questions": ["a?"]}\n```\nthanks'), { abstain: false, questions: ['a?'] });
  assert.equal(parseJsonObject('no json here'), null);
});

test('rate-limit helpers read retryDelay and spot daily quotas', async () => {
  const { retryDelayMs, isDailyQuota } = await import('./model');
  assert.equal(retryDelayMs(new Error('{"error":{"code":429,"details":[{"retryDelay":"37s"}]}}')), 37000);
  assert.equal(retryDelayMs(new Error('503 UNAVAILABLE')), null);
  assert.equal(isDailyQuota(new Error('Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel-FreeTier')), true);
  assert.equal(isDailyQuota(new Error('Quota exceeded: GenerateRequestsPerMinutePerProjectPerModel-FreeTier')), false);
});

// ------------------------------------------------------------------ integration helpers for Members 1 and 3

test('handleSolve hands Member 1 task types to a connected Member 1 solver', async () => {
  const seen: string[] = [];
  const member1: Member1Solver = async (task, toolsUrl, opts) => {
    seen.push(`${task.type}@${toolsUrl}/${opts.maxToolCalls}`);
    return { abstain: false, output: { ranked_ids: ['2005.11401'] }, trace: { steps: 1 } };
  };
  const res = await handleSolve(
    { task: { id: 'fp-1', type: 'find_papers', input: { topic: 'x' } }, tools_url: 'http://bench/tools' },
    { model: scriptedModel([], {}), maxToolCalls: 15, member1 },
  );
  assert.deepEqual(res.output, { ranked_ids: ['2005.11401'] });
  assert.deepEqual(seen, ['find_papers@http://bench/tools/15']);
});

test('mountBenchRoutes serves /health and /solve on an express app', async () => {
  const app = express();
  app.use(express.json());
  mountBenchRoutes(app, { model: scriptedModel([], {}), maxToolCalls: 15 });
  const server = app.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const health = (await (await fetch(`${base}/health`)).json()) as { name: string };
    assert.match(health.name, /fake:scripted/);
    const solve = await fetch(`${base}/solve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: { id: 'cl-1', type: 'citation_links', input: {} }, tools_url: 'http://bench/tools' }),
    });
    const body = (await solve.json()) as { abstain: boolean; trace: { unsupported?: boolean } };
    assert.equal(body.abstain, true);
    assert.equal(body.trace.unsupported, true);
    const bad = await fetch(`${base}/solve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});

test('benchToolsBackend plugs into Member 1 retrieveCorpusForTopic and returns corpus arXiv IDs', async () => {
  const backend = createBenchToolsBackend('http://bench/tools', fakeTools());
  const bundle = await retrieveCorpusForTopic('attack', 6, backend);
  assert.ok(bundle.ranked_ids.length > 0);
  assert.ok(bundle.ranked_ids.every((id) => /^\d{4}\.\d{4,5}$/.test(id)));
  assert.deepEqual(await backend.list_sections('9999.99999'), []); // tool error -> empty, not a throw
  assert.equal(await backend.get_metadata('9999.99999'), null);
});

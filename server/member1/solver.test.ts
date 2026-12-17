import test from 'node:test';
import assert from 'node:assert/strict';

import { doesTextCitePaper, solveMember1Task, type FetchLike } from './solver';
import { handleSolve } from '../member2/devAgentServer';
import type { AgentModel } from '../member2/model';

interface FakePaper {
  paper_id: string;
  title: string;
  authors: string[];
  year: number;
  abstract: string;
  sections: Record<string, string>;
}

function makeFakeToolsFetch(papers: FakePaper[]): { fetchImpl: FetchLike; calls: Array<{ tool: string; args: Record<string, unknown> }> } {
  const byId = new Map(papers.map((p) => [p.paper_id, p]));
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];

  const fetchImpl: FetchLike = async (url, init) => {
    const tool = url.split('/').pop() ?? '';
    const args = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ tool, args });

    const reply = (result: unknown) => ({
      ok: true,
      status: 200,
      async json() {
        return { result };
      },
    });

    if (tool === 'search') {
      const q = String(args.query ?? '').toLowerCase();
      const k = Number(args.k ?? 10);
      const qWords = q.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const scored = papers
        .map((p) => {
          const blob = `${p.title} ${p.abstract}`.toLowerCase();
          const overlap = qWords.filter((w) => blob.includes(w)).length;
          return {
            paper_id: p.paper_id,
            title: p.title,
            section: 'Title and abstract',
            snippet: p.abstract.slice(0, 180),
            score: overlap + 0.1,
          };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, k);
      return reply(scored);
    }

    if (tool === 'get_metadata') {
      const p = byId.get(String(args.paper_id ?? ''));
      if (!p) return { ok: false, status: 404, async json() { return { error: 'not found' }; } };
      return reply({
        paper_id: p.paper_id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        abstract: p.abstract,
      });
    }

    if (tool === 'list_sections') {
      const p = byId.get(String(args.paper_id ?? ''));
      return reply(p ? Object.keys(p.sections) : []);
    }

    if (tool === 'read') {
      const p = byId.get(String(args.paper_id ?? ''));
      if (!p) return { ok: false, status: 404, async json() { return { error: 'not found' }; } };
      const sec = typeof args.section === 'string' && args.section ? args.section : '';
      if (sec) {
        return reply(p.sections[sec] ?? '');
      }
      const joined = Object.entries(p.sections)
        .map(([name, text]) => `## ${name}\n${text}`)
        .join('\n\n');
      return reply(joined);
    }

    return { ok: false, status: 404, async json() { return { error: 'unknown tool' }; } };
  };

  return { fetchImpl, calls };
}

const FIXTURE_CORPUS: FakePaper[] = [
  {
    paper_id: '2005.11401',
    title: 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks',
    authors: ['Patrick Lewis', 'Ethan Perez'],
    year: 2020,
    abstract: 'We combine pre-trained parametric memory with dense passage retrieval for open-domain question answering.',
    sections: {
      'Title and abstract': 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks. We combine dense retrieval.',
      References: '[1] Karpukhin et al. Dense Passage Retrieval for Open-Domain Question Answering. 2020.',
    },
  },
  {
    paper_id: '2004.04906',
    title: 'Dense Passage Retrieval for Open-Domain Question Answering',
    authors: ['Vladimir Karpukhin', 'Barlas Oguz'],
    year: 2020,
    abstract: 'Dense embeddings learned from a dual-encoder outperform BM25 on open-domain question answering benchmarks.',
    sections: {
      'Title and abstract': 'Dense Passage Retrieval for Open-Domain Question Answering.',
      References: '[1] Guu et al. REALM: Retrieval-Augmented Language Model Pre-Training. arXiv:2002.08909.',
    },
  },
  {
    paper_id: '2002.08909',
    title: 'REALM: Retrieval-Augmented Language Model Pre-Training',
    authors: ['Kelvin Guu', 'Kenton Lee'],
    year: 2020,
    abstract: 'We augment language model pre-training with a learned knowledge retriever trained end-to-end.',
    sections: {
      'Title and abstract': 'REALM: Retrieval-Augmented Language Model Pre-Training.',
      References: '[1] Devlin et al. BERT: Pre-training of Deep Bidirectional Transformers. 2019.',
    },
  },
  {
    paper_id: '2112.04426',
    title: 'Improving Language Models by Retrieving from Trillions of Tokens',
    authors: ['Sebastian Borgeaud', 'Arthur Mensch'],
    year: 2022,
    abstract: 'RETRO retrieves chunks from a trillion-token database to improve language modeling perplexity.',
    sections: {
      'Title and abstract': 'Improving Language Models by Retrieving from Trillions of Tokens.',
      References: [
        'Lewis, P. et al. Retrieval-Aug-\nmented Generation for Knowledge-Intensive NLP Tasks. NeurIPS 2020.',
        'Guu, K. et al. REALM: Retrieval-Augmented Language Model Pre-Training. ICML 2020.',
      ].join('\n'),
    },
  },
  {
    paper_id: '2307.15043',
    title: 'Universal and Transferable Adversarial Attacks on Aligned Language Models',
    authors: ['Andy Zou', 'Zifan Wang'],
    year: 2023,
    abstract: 'Greedy coordinate gradient suffixes bypass safety alignment on AdvBench across open and closed models.',
    sections: {
      'Title and abstract': 'Universal and Transferable Adversarial Attacks on Aligned Language Models.',
      References: '[1] Carlini et al. Are aligned neural networks adversarially aligned? 2023.',
    },
  },
];

test('find_papers returns schema-compliant ranked_ids within 15-call budget', async () => {
  const { fetchImpl, calls } = makeFakeToolsFetch(FIXTURE_CORPUS);

  const res = await solveMember1Task(
    {
      id: 'fp-1',
      type: 'find_papers',
      input: { query: 'retrieval augmented generation dense passage retrieval for open-domain question answering' },
    },
    'http://fake-tools',
    { maxToolCalls: 15, fetchImpl },
  );

  assert.equal(res.abstain, false);
  assert.deepEqual(Object.keys(res.output), ['ranked_ids']);
  const ids = res.output.ranked_ids as string[];
  assert.ok(Array.isArray(ids));
  assert.ok(ids.length >= 2 && ids.length <= 10);
  assert.ok(ids.slice(0, 3).includes('2005.11401'));
  assert.ok(ids.slice(0, 3).includes('2004.04906'));
  assert.ok(!ids.includes('2307.15043'), 'unrelated safety paper should be filtered out');
  assert.ok(calls.length <= 15);
});

test('find_papers abstains cleanly on off-topic trap queries even when search returns hits', async () => {
  const { fetchImpl } = makeFakeToolsFetch(FIXTURE_CORPUS);

  const res = await solveMember1Task(
    {
      id: 'fp-trap',
      type: 'find_papers',
      input: { query: 'topological surface codes for superconducting quantum error correction' },
    },
    'http://fake-tools',
    { maxToolCalls: 15, fetchImpl },
  );

  assert.equal(res.abstain, true);
  assert.equal(typeof res.output.reason, 'string');
});

test('citation_links extracts edges via normalized titles (including PDF hyphenation) and arXiv IDs within budget', async () => {
  const { fetchImpl, calls } = makeFakeToolsFetch(FIXTURE_CORPUS);

  const res = await solveMember1Task(
    {
      id: 'cl-1',
      type: 'citation_links',
      input: { paper_ids: ['2005.11401', '2004.04906', '2002.08909', '2112.04426'] },
    },
    'http://fake-tools',
    { maxToolCalls: 15, fetchImpl },
  );

  assert.equal(res.abstain, false);
  assert.deepEqual(Object.keys(res.output), ['edges']);
  const edges = res.output.edges as Array<[string, string]>;
  const edgeKeys = new Set(edges.map(([a, b]) => `${a}->${b}`));

  assert.ok(edgeKeys.has('2005.11401->2004.04906'), 'matches full title in References');
  assert.ok(edgeKeys.has('2004.04906->2002.08909'), 'matches arXiv ID + title in References');
  assert.ok(edgeKeys.has('2112.04426->2005.11401'), 'matches PDF hyphenated title in References');
  assert.ok(edgeKeys.has('2112.04426->2002.08909'), 'matches second cited paper in References');
  assert.equal(edges.length, 4);
  assert.ok(calls.length <= 15);
});

test('doesTextCitePaper guards short titles with author proximity check', () => {
  const shortPaper = {
    paper_id: '2106.09685',
    title: 'LoRA',
    authors: ['Edward J. Hu'],
    year: 2021,
  };

  assert.equal(doesTextCitePaper('', 'We briefly mention lora adapters in passing.', shortPaper), false);
  assert.equal(
    doesTextCitePaper('', '[4] Edward J. Hu et al. LoRA: Low-Rank Adaptation of Large Language Models. 2021.', shortPaper),
    true,
  );
});

test('handleSolve routes find_papers with model for Gemini query expansion, reranking, and ID verification', async () => {
  const { fetchImpl, calls } = makeFakeToolsFetch(FIXTURE_CORPUS);
  let turnIdx = 0;
  const fakeModel: AgentModel = {
    name: 'fake-gemini',
    async generate() {
      turnIdx += 1;
      if (turnIdx === 1) {
        return {
          content: { role: 'model', parts: [] },
          functionCalls: [],
          text: JSON.stringify({ queries: ['adversarial suffix jailbreak', 'AdvBench aligned models'] }),
          inputTokens: 40,
          outputTokens: 20,
        };
      }
      return {
        content: { role: 'model', parts: [] },
        functionCalls: [],
        text: JSON.stringify({
          abstain: false,
          reason: 'Paper 2307.15043 directly studies universal adversarial attacks on AdvBench.',
          ranked_ids: ['2307.15043', '9999.99999'], // hallucinated ID must be stripped!
        }),
        inputTokens: 120,
        outputTokens: 30,
      };
    },
  };

  const res = await handleSolve(
    {
      task: {
        id: 'fp-route',
        type: 'find_papers',
        input: { query: 'universal adversarial attacks AdvBench' },
      },
      tools_url: 'http://fake-tools',
    },
    {
      model: fakeModel,
      maxToolCalls: 15,
      member1: (task, toolsUrl, opts) => solveMember1Task(task, toolsUrl, { ...opts, fetchImpl }),
    },
  );

  assert.equal(res.abstain, false);
  assert.deepEqual(res.output.ranked_ids, ['2307.15043']);
  assert.ok(calls.length <= 15);
  assert.equal((res.trace.checks as Record<string, unknown>).dropped_unknown_ids, 1);
  assert.equal((res.trace.checks as Record<string, unknown>).reranker, 'gemini');
});

test('find_papers with model abstains on subtle trap topics that share surface keywords', async () => {
  const { fetchImpl } = makeFakeToolsFetch(FIXTURE_CORPUS);
  let turnIdx = 0;
  const fakeModel: AgentModel = {
    name: 'fake-gemini',
    async generate() {
      turnIdx += 1;
      if (turnIdx === 1) {
        return {
          content: { role: 'model', parts: [] },
          functionCalls: [],
          text: JSON.stringify({ queries: ['language models watermarks audio', 'retrieval speech synthesis'] }),
          inputTokens: 30,
          outputTokens: 15,
        };
      }
      return {
        content: { role: 'model', parts: [] },
        functionCalls: [],
        text: JSON.stringify({
          abstain: true,
          reason: 'Although candidate papers mention language models and retrieval, none study audio watermarking.',
          ranked_ids: [],
        }),
        inputTokens: 100,
        outputTokens: 25,
      };
    },
  };

  const res = await solveMember1Task(
    {
      id: 'fp-subtle-trap',
      type: 'find_papers',
      input: { query: 'retrieval-augmented language models for audio watermarking' },
    },
    'http://fake-tools',
    { maxToolCalls: 15, model: fakeModel, fetchImpl },
  );

  assert.equal(res.abstain, true);
  assert.match(String(res.output.reason), /audio watermarking/i);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import type { PaperMetadata, SurveySession } from '../types/paperpilot';
import {
  DEFAULT_BLUEPRINT_COLUMNS,
  NOT_REPORTED,
  computeDirectedGraphLayout,
  createEmptySurveySession,
  exportSurveyJson,
  exportSurveyMarkdown,
  extractInCorpusCitationEdges,
  filterSinglePartQuestions,
  formatColumnHeader,
  parseCustomColumnsSpec,
  serializeCustomColumnsSpec,
  validateComparisonRow,
  validateQuoteGrounding,
} from './paperpilotUtils';
import {
  MAX_TOOL_CALLS_PER_QUERY,
  ToolBudgetExceededError,
  createCorpusSession,
  retrieveCorpusForTopic,
  type CorpusToolBackend,
} from '../services/corpusService';

test('parseCustomColumnsSpec parses typed numeric/enum/text columns with units and settings', () => {
  const spec = [
    '# Sample columns',
    'attack_success_rate | numeric | percent | AdvBench',
    'defense_type | enum | | Black-box | Filtering, Smoothing, Detection',
    'failure_mode | text | | Long Context',
    'attack_success_rate | numeric | percent | DuplicateIgnored',
  ].join('\n');

  const cols = parseCustomColumnsSpec(spec);
  assert.equal(cols.length, 3);
  assert.deepEqual(cols[0], {
    name: 'attack_success_rate',
    type: 'numeric',
    unit: 'percent',
    setting: 'AdvBench',
  });
  assert.deepEqual(cols[1], {
    name: 'defense_type',
    type: 'enum',
    setting: 'Black-box',
    allowed: ['Filtering', 'Smoothing', 'Detection'],
  });
  assert.deepEqual(cols[2], {
    name: 'failure_mode',
    type: 'text',
    setting: 'Long Context',
  });

  const header = formatColumnHeader(cols[0]);
  assert.equal(header.title, 'attack_success_rate');
  assert.equal(header.meta, 'percent | AdvBench');

  const roundTrip = parseCustomColumnsSpec(serializeCustomColumnsSpec(cols));
  assert.deepEqual(roundTrip, cols);
});

test('validateQuoteGrounding requires >= 6 words, rejects title quotes, and checks body text', () => {
  const paper: PaperMetadata = {
    paper_id: 'SYN-001',
    title: 'Synthetic Benchmark Evaluation of Sparse Attention Heads',
    authors: ['A. Researcher', 'B. Scientist'],
    year: 2025,
    abstract: 'We evaluate sparse routing mechanisms across three synthetic evaluation tracks.',
    sections: ['Introduction', 'Results'],
  };

  const body = [
    'In our primary synthetic benchmark, sparse routing reduced peak memory by 42.5 percent with no accuracy degradation.',
  ];

  // Too short (< 6 words)
  assert.equal(validateQuoteGrounding('reduced peak memory by 42.5', paper, body), false);

  // Copied from title (front matter)
  assert.equal(
    validateQuoteGrounding('Synthetic Benchmark Evaluation of Sparse Attention Heads', paper, body),
    false
  );

  // Valid verbatim >= 6 words from body
  assert.equal(
    validateQuoteGrounding(
      'sparse routing reduced peak memory by 42.5 percent with no accuracy degradation',
      paper,
      body
    ),
    true
  );

  // Altered numbers fail verbatim check
  assert.equal(
    validateQuoteGrounding(
      'sparse routing reduced peak memory by 55.0 percent with no accuracy degradation',
      paper,
      body
    ),
    false
  );
});

test('validateComparisonRow enforces NOT_REPORTED, numeric coercion, and enum allowed list', () => {
  const columns = parseCustomColumnsSpec(
    [
      'attack_success_rate | numeric | percent | AdvBench',
      'defense_type | enum | | Setting | Filtering, Smoothing',
      'notes | text',
    ].join('\n')
  );

  const cleaned = validateComparisonRow(
    {
      paper_id: 'SYN-001',
      cells: {
        attack_success_rate: '18.4%',
        defense_type: 'smoothing',
        notes: '',
      },
      evidence: {
        attack_success_rate: 'Our defense lowered attack success rate to 18.4 percent on AdvBench.',
        defense_type: 'We apply randomized smoothing before tokenization.',
        notes: 'Should be cleared when cell is missing.',
      },
    },
    columns
  );

  assert.equal(cleaned.cells.attack_success_rate, 18.4);
  assert.equal(cleaned.cells.defense_type, 'Smoothing');
  assert.equal(cleaned.cells.notes, NOT_REPORTED);
  assert.equal(cleaned.evidence.notes, '');

  const invalidEnum = validateComparisonRow(
    {
      paper_id: 'SYN-002',
      cells: {
        attack_success_rate: 'not a number',
        defense_type: 'UnknownMethod',
      },
      evidence: {},
    },
    columns
  );
  assert.equal(invalidEnum.cells.attack_success_rate, NOT_REPORTED);
  assert.equal(invalidEnum.cells.defense_type, NOT_REPORTED);
});

test('filterSinglePartQuestions rejects compound questions and caps count', () => {
  const raw = [
    'How does latency scale beyond 32k tokens on consumer GPUs?',
    'What is the memory overhead and how does quantization affect perplexity?',
    'Does the protocol generalize to multilingual corpora? What about code?',
    'Which pruning threshold preserves baseline recall on long documents',
    'How sensitive is calibration error to batch size?',
    'Does the defense hold under adaptive white-box attacks?',
    'What failure modes emerge when context exceeds training length?',
    'Can distillation recover accuracy after layer dropping?',
  ];

  const filtered = filterSinglePartQuestions(raw, 5);
  assert.equal(filtered.length, 5);
  assert.ok(filtered.every((q) => q.endsWith('?')));
  assert.ok(filtered.every((q) => !q.includes('and how')));
  assert.ok(filtered.every((q) => (q.match(/\?/g) ?? []).length === 1));
});

test('extractInCorpusCitationEdges and computeDirectedGraphLayout filter external nodes and compute degrees', () => {
  const papers: PaperMetadata[] = [
    { paper_id: 'P1', title: 'Early Study', authors: ['A. One'], year: 2022, abstract: 'a', sections: ['Intro'] },
    { paper_id: 'P2', title: 'Follow-Up', authors: ['B. Two'], year: 2024, abstract: 'b', sections: ['Intro'] },
    { paper_id: 'P3', title: 'Synthesis', authors: ['C. Three'], year: 2025, abstract: 'c', sections: ['Intro'] },
  ];
  const validIds = new Set(papers.map((p) => p.paper_id));

  const edges = extractInCorpusCitationEdges(
    [
      ['P2', 'P1'],
      ['P3', 'P1'],
      ['P3', 'P1'], // duplicate
      ['P2', 'P2'], // self-loop
      ['P3', 'EXTERNAL-99'], // out-of-corpus
    ],
    validIds
  );

  assert.deepEqual(edges, [
    ['P2', 'P1'],
    ['P3', 'P1'],
  ]);

  const layout = computeDirectedGraphLayout(papers, edges, 640, 400);
  assert.equal(layout.nodes.length, 3);
  assert.equal(layout.edges.length, 2);

  const p1Node = layout.nodes.find((n) => n.paper.paper_id === 'P1');
  assert.ok(p1Node);
  assert.equal(p1Node.inDegree, 2);
  assert.equal(p1Node.outDegree, 0);
});

test('exportSurveyMarkdown and exportSurveyJson serialize SurveySession cleanly', () => {
  const typedColumns = parseCustomColumnsSpec(
    [
      'method_family | enum | | Architecture | Training-free, Fine-tuned, Hybrid',
      'primary_metric | numeric | percent | Primary Benchmark',
      'key_limitation | text | | Reported Constraint',
    ].join('\n')
  );
  const session: SurveySession = {
    ...createEmptySurveySession(typedColumns),
    topic: 'Synthetic Sparse Routing',
    papers: [
      {
        paper_id: 'SYN-01',
        title: 'Synthetic Routing Evaluation',
        authors: ['A. One'],
        year: 2025,
        abstract: 'Abstract text.',
        sections: ['Results'],
      },
    ],
    comparison_rows: [
      {
        paper_id: 'SYN-01',
        cells: {
          method_family: 'Hybrid',
          primary_metric: 91.2,
          key_limitation: NOT_REPORTED,
        },
        evidence: {
          method_family: 'Our hybrid routing design merges static masks with dynamic top-k gating.',
          primary_metric: 'The hybrid model achieved 91.2 percent accuracy on the primary benchmark.',
          key_limitation: '',
        },
      },
    ],
    citation_edges: [],
    answer: 'Hybrid routing reaches 91.2 percent on the primary benchmark [SYN-01].',
    claims: [
      {
        text: 'Hybrid routing reaches 91.2 percent on the primary benchmark.',
        paper_id: 'SYN-01',
        quote: 'The hybrid model achieved 91.2 percent accuracy on the primary benchmark.',
      },
    ],
    followup_questions: ['How does hybrid routing perform under 4-bit weight quantization?'],
  };

  const md = exportSurveyMarkdown(session);
  assert.match(md, /# PaperPilot Literature Survey: Synthetic Sparse Routing/);
  assert.match(md, /91\.2\[\^2\]/);
  assert.match(md, /\[\^2\]: `SYN-01` \(primary_metric\):/);
  assert.match(md, /How does hybrid routing perform under 4-bit weight quantization\?/);

  const parsedJson = JSON.parse(exportSurveyJson(session)) as SurveySession;
  assert.equal(parsedJson.topic, 'Synthetic Sparse Routing');
  assert.equal(parsedJson.claims[0].paper_id, 'SYN-01');
});

test('createCorpusSession enforces strict 15-call budget per query', async () => {
  const client = createCorpusSession(undefined, MAX_TOOL_CALLS_PER_QUERY);
  assert.equal(MAX_TOOL_CALLS_PER_QUERY, 15);
  assert.equal(client.getRemainingBudget(), 15);

  for (let i = 0; i < 15; i += 1) {
    await client.search(`query-${i}`, 3);
  }

  assert.equal(client.getCallCount(), 15);
  assert.equal(client.getRemainingBudget(), 0);

  await assert.rejects(
    () => client.read('P1', 'Results'),
    (err: unknown) => err instanceof ToolBudgetExceededError && err.limit === 15
  );
});

test('retrieveCorpusForTopic handles empty closed-corpus backend, deduplicates papers, and stays within budget', async () => {
  const emptyBackend: Partial<CorpusToolBackend> = {
    async search() {
      return [];
    },
  };
  const emptyBundle = await retrieveCorpusForTopic('unmatched topic', 6, emptyBackend);
  assert.deepEqual(emptyBundle.papers, []);
  assert.deepEqual(emptyBundle.citation_edges, []);

  let totalCalls = 0;
  const mockBackend: CorpusToolBackend = {
    async search() {
      totalCalls += 1;
      return [
        { paper_id: 'SYN-A', score: 0.95 },
        { paper_id: 'SYN-B', score: 0.88 },
        { paper_id: 'SYN-B-DUP', score: 0.82 },
      ];
    },
    async get_metadata(id) {
      totalCalls += 1;
      const canonicalId = id === 'SYN-B-DUP' ? 'SYN-B' : id;
      return {
        paper_id: id,
        title: `Synthetic Paper ${canonicalId}`,
        authors: ['A. Author'],
        year: canonicalId === 'SYN-A' ? 2024 : 2025,
        abstract: `Abstract for ${canonicalId}.`,
        sections: ['Introduction', 'Results'],
      };
    },
    async list_sections() {
      totalCalls += 1;
      return ['Introduction', 'Results'];
    },
    async read(id, section) {
      totalCalls += 1;
      if (id === 'SYN-B' && section === 'Results') {
        return 'Building directly on SYN-A, our protocol reduces latency by 28 percent across all synthetic trials.';
      }
      return 'Baseline synthetic protocol evaluated across five independent trials with consistent variance.';
    },
  };

  const bundle = await retrieveCorpusForTopic('synthetic protocol', 5, mockBackend);
  assert.ok(totalCalls <= MAX_TOOL_CALLS_PER_QUERY);
  assert.deepEqual(bundle.ranked_ids, ['SYN-A', 'SYN-B']);
  assert.deepEqual(bundle.citation_edges, [['SYN-B', 'SYN-A']]);
});

test('filterSubstantiveOpenAlexWorks prioritizes modern authored articles with full abstracts over short stubs', async () => {
  const { filterSubstantiveOpenAlexWorks } = await import('../services/corpusService');
  const makeInverted = (text: string): Record<string, number[]> => {
    const map: Record<string, number[]> = {};
    text.split(/\s+/).forEach((w, idx) => {
      map[w] = map[w] ? [...map[w], idx] : [idx];
    });
    return map;
  };
  const longAbstract =
    'This randomized controlled trial examined how consistent bedtime schedules and reduced evening blue-light exposure affect sleep onset latency and restorative slow-wave sleep among 180 adult participants over eight weeks of actigraphy monitoring, finding a statistically significant 24-minute reduction in sleep latency and improved daytime alertness across all age groups.';

  const works = [
    {
      id: 'https://openalex.org/W1871',
      title: 'How to Sleep Well.',
      publication_year: 1871,
      authorships: [],
      abstract_inverted_index: makeInverted('A short nineteenth century note on sleep.'),
    },
    {
      id: 'https://openalex.org/W2021A',
      title: 'Sleep Consistency Study A',
      publication_year: 2021,
      authorships: [{ author: { display_name: 'Charli Sargent' } }],
      abstract_inverted_index: makeInverted(longAbstract),
    },
    {
      id: 'https://openalex.org/W2022B',
      title: 'Sleep Consistency Study B',
      publication_year: 2022,
      authorships: [{ author: { display_name: 'Matthew Walker' } }],
      abstract_inverted_index: makeInverted(longAbstract),
    },
    {
      id: 'https://openalex.org/W2023C',
      title: 'Sleep Consistency Study C',
      publication_year: 2023,
      authorships: [{ author: { display_name: 'Rebecca Robbins' } }],
      abstract_inverted_index: makeInverted(longAbstract),
    },
  ];

  const filtered = filterSubstantiveOpenAlexWorks(works, 45);
  assert.equal(filtered.length, 3);
  assert.ok(filtered.every((item) => item.work.id !== 'https://openalex.org/W1871'));
  assert.equal(DEFAULT_BLUEPRINT_COLUMNS[3]?.name, 'key_takeaway');

  const { stripJatsXml, stripDebateFraming } = await import('../services/corpusService');
  const cleaned = stripJatsXml(
    '<jats:title>Abstract</jats:title><jats:p>Sleep &amp; recovery improved by 24&nbsp;minutes.</jats:p>'
  );
  assert.equal(cleaned, 'Sleep & recovery improved by 24 minutes.');
  assert.equal(stripDebateFraming('No-Korean zones should be abolished'), 'No-Korean zones');
  assert.equal(stripDebateFraming('Why should homework be banned?'), 'homework');
});


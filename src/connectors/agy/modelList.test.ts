import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelList } from './modelList.js';
import { MODELS, DEFAULT_MODEL, REVIEW_MODEL } from './constants.js';

// Representative `agy models` output: tab-separated rows on stdout,
// preceded by the progress line the CLI emits on stderr.
const AGY_MODELS = [
  'Fetching available models...',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
  'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  '',
].join('\n');

test('parses the tab-separated id/label model rows', () => {
  const models = parseModelList(AGY_MODELS);
  assert.equal(models.length, 6);
  assert.deepEqual(models[0], {
    id: 'gemini-4-hydrogen-high',
    label: 'Gemini 4 Hydrogen (High)',
  });
  assert.deepEqual(models.at(-1), {
    id: 'gpt-oss-120b-medium',
    label: 'GPT-OSS 120B (Medium)',
  });
});

test("drops the 'Fetching available models...' progress line", () => {
  assert.ok(!parseModelList(AGY_MODELS).some(m => m.label.includes('Fetching')));
});

test('falls back to label-only rows (CLI v1.0.x format)', () => {
  const models = parseModelList('Gemini 3.1 Pro (Low)\nGPT-OSS 120B (Medium)\n');
  assert.deepEqual(models, [
    { id: '', label: 'Gemini 3.1 Pro (Low)' },
    { id: '', label: 'GPT-OSS 120B (Medium)' },
  ]);
});

test('returns nothing for empty or progress-only output', () => {
  assert.deepEqual(parseModelList(''), []);
  assert.deepEqual(parseModelList('\n  \nFetching available models...\n'), []);
});

test('collapses rows duplicated across stdout and stderr (TTY runs)', () => {
  const row = 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)';
  assert.deepEqual(parseModelList(`${row}\n${row}`), [
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  ]);
});

test('every label in MODELS is unique and non-empty', () => {
  const labels = Object.values(MODELS);
  assert.ok(labels.every(l => l.trim().length > 0));
  assert.equal(new Set(labels).size, labels.length);
});

test('known models and defaults include Hydrogen effort variants', () => {
  const expected = [
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-carbon-low',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-high',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'claude-opus-5-5-low',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-low',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-high',
    'gpt-oss-120b-medium',
    'gemini-pro-orchestrator-neon',
  ];
  assert.deepEqual(Object.values(MODELS), expected);
  assert.equal(DEFAULT_MODEL, 'gemini-4-hydrogen-medium');
  assert.equal(REVIEW_MODEL, 'gemini-4-carbon-high');
});

test('retired and unknown model ids still parse', () => {
  assert.deepEqual(
    parseModelList('gemini-3.8-flash-high\tGemini 3.8 Flash (High)\nunknown-id\tUnknown Model'),
    [
      { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
      { id: 'unknown-id', label: 'Unknown Model' },
    ]
  );
});

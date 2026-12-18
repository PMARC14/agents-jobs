import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelList } from './modelList.js';
import { MODELS, DEFAULT_MODEL, REVIEW_MODEL } from './constants.js';

// Representative `agy models` output: tab-separated rows on stdout,
// preceded by the progress line the CLI emits on stderr.
const AGY_MODELS = [
  'Fetching available models...',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-carbon-high\tGemini Carbon (High)',
  'gemini-3.1-pro-high\tGemini 3.1 Pro (High)',
  'claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  '',
].join('\n');

test('parses the tab-separated id/label model rows', () => {
  const models = parseModelList(AGY_MODELS);
  assert.equal(models.length, 6);
  assert.deepEqual(models[0], {
    id: 'gemini-helium-high',
    label: 'Gemini Helium (High)',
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
  const row = 'gemini-helium-low\tGemini Helium (Low)';
  assert.deepEqual(parseModelList(`${row}\n${row}`), [
    { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
  ]);
});

test('every label in MODELS is unique and non-empty', () => {
  const labels = Object.values(MODELS);
  assert.ok(labels.every(l => l.trim().length > 0));
  assert.equal(new Set(labels).size, labels.length);
});

test('known models and defaults include Helium effort variants', () => {
  const expected = [
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-carbon-low',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-high',
    'gemini-helium-low',
    'gemini-helium-medium',
    'gemini-helium-high',
    'gemini-helium-xhigh',
    'claude-opus-5-5-low',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-low',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-high',
    'gpt-oss-120b-medium',
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-neon',
  ];
  assert.deepEqual(Object.values(MODELS), expected);
  assert.equal(DEFAULT_MODEL, 'gemini-helium-medium');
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

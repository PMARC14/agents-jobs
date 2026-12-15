import { test } from 'node:test';
import assert from 'node:assert/strict';
import { elicitationForm } from './codexElicitation.js';

const form = (properties: object) =>
  elicitationForm({ mode: 'form', message: 'Q?', requestedSchema: { type: 'object', properties } });

test('zero-field forms accept with empty content unless the answer declines', () => {
  const f = form({});
  assert.deepEqual(f.reply('yes'), { action: 'accept', content: {} });
  assert.deepEqual(f.reply('ok, go ahead'), { action: 'accept', content: {} });
  for (const word of ['no', 'decline', 'Cancel'])
    assert.deepEqual(f.reply(word), { action: 'decline' });
});

test('decline and cancel answers decline URL and free-text string forms', () => {
  const url = elicitationForm({ mode: 'url', message: 'Open', url: 'https://example.test' });
  assert.deepEqual(url.reply('done'), { action: 'accept' });
  assert.deepEqual(url.reply('decline'), { action: 'decline' });
  const text = form({ note: { type: 'string' } });
  assert.deepEqual(text.reply('hello'), { action: 'accept', content: { note: 'hello' } });
  assert.deepEqual(text.reply('cancel'), { action: 'decline' });
  assert.deepEqual(text.reply('decline'), { action: 'decline' });
});

test('multi-field question lists field names and types', () => {
  const f = form({
    name: { type: 'string' },
    count: { type: 'integer' },
    env: { enum: ['a', 'b'] },
  });
  assert.match(f.question, /name \(string\), count \(integer\), env \(enum\)/);
});

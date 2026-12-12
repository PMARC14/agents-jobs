import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('Review 6: the docs describe cross-server control as control/<id>.json with <id>.ack.json, never a single control.json', () => {
  const docs = readFileSync(resolve('docs/agents-jobs.md'), 'utf8');
  assert.doesNotMatch(docs, /`control\.json`/);
  assert.match(docs, /`control\/<id>\.json`[^.]*`control\/<id>\.ack\.json`/);
});

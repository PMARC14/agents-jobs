import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toolRegistry } from '../server/tools.js';

test('the docs describe cross-server control as control/<id>.json with <id>.ack.json, never a single control.json', () => {
  const docs = readFileSync(resolve('docs/agents-jobs.md'), 'utf8');
  assert.doesNotMatch(docs, /`control\.json`/);
  assert.match(docs, /`control\/<id>\.json`[^.]*`control\/<id>\.ack\.json`/);
});

test('every registered tool is named in the README and the server reference', () => {
  const readme = readFileSync(resolve('README.md'), 'utf8');
  const docs = readFileSync(resolve('docs/agents-jobs.md'), 'utf8');
  const names = toolRegistry.map(tool => tool.name);
  assert.ok(
    names.includes('agent_status') && names.includes('health'),
    'the registry is populated'
  );
  for (const name of names) {
    assert.ok(readme.includes(`\`${name}\``), `README.md does not name ${name}`);
    // The reference writes per-connector tools as `<p>_agent` and `<p>_usage`.
    const generic = name.replace(/^[a-z]+_(agent|usage)$/, '<p>_$1');
    assert.ok(docs.includes(`\`${generic}\``), `docs/agents-jobs.md does not name ${generic}`);
  }
});

test('the launch settings document the preset option and its three examples', () => {
  const docs = readFileSync(resolve('docs/agents-jobs.md'), 'utf8');
  assert.match(docs, /^\| `preset` +\|/m);
  assert.match(docs, /^### Presets$/m);
  for (const name of ['explore', 'implement', 'review'])
    assert.match(docs, new RegExp(`"${name}": \\{ "mode"`));
});

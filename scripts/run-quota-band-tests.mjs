#!/usr/bin/env node
// Runs plugins/quota-band/hooks/register.test.ts under Node 26 without the Claude Code binary.
// Provides minimal shims for `claude-code` (atom/read/update), `claude-code/testing` (test/expect),
// and JSX in register.tsx. Keep `claude plugin test plugins/quota-band` as the authoritative local check.
import fs from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testFile = path.join(repo, 'plugins', 'quota-band', 'hooks', 'register.test.ts');

const claudeCodeShim = `
export function atom(spec, initial) { return { ...spec, initial }; }
export async function read(engine, a) {
  const held = await engine.state.get({ plugin: a.plugin, key: a.key });
  return held.value === undefined ? a.initial : held.value;
}
export async function update(engine, a, fn) {
  for (let tries = 0; tries < 8; tries++) {
    const held = await engine.state.get({ plugin: a.plugin, key: a.key });
    const current = held.value === undefined ? a.initial : held.value;
    const next = fn(current);
    const wrote = await engine.state.set({ plugin: a.plugin, key: a.key }, next, { ifVersion: held.version });
    if (wrote.isSet) return next;
  }
  throw new Error('update: too many concurrent writes');
}
`;

const testingShim = `
import assert from 'node:assert/strict';
export { test } from 'node:test';
export function expect(actual) {
  return {
    toBe(expected) { assert.strictEqual(actual, expected); },
    toEqual(expected) { assert.deepStrictEqual(actual, expected); },
    toContain(expected) {
      if (typeof actual === 'string') assert.ok(actual.includes(expected), JSON.stringify(actual) + ' does not include ' + JSON.stringify(expected));
      else assert.ok(Array.isArray(actual) && actual.includes(expected), JSON.stringify(actual) + ' does not contain ' + JSON.stringify(expected));
    },
  };
}
`;

function transformBandJsx(source) {
  // Replace the single Ink JSX line in register.tsx with a plain element object so Node can execute it.
  return source.replace(
    /<Box><Text dimColor=\{([^}]+)\} color=\{([^}]+)\}>\{([^}]+)\}<\/Text><\/Box>/g,
    '({ type: Box, props: { children: { type: Text, props: { dimColor: $1, color: $2, children: $3 } } } })',
  );
}

const VIRTUAL_CLAUDE = 'virtual:claude-code';
const VIRTUAL_TESTING = 'virtual:claude-code/testing';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'claude-code') return { url: VIRTUAL_CLAUDE, shortCircuit: true };
    if (specifier === 'claude-code/testing') return { url: VIRTUAL_TESTING, shortCircuit: true };
    if (specifier === './register' && context.parentURL?.endsWith('/register.test.ts')) {
      const target = path.join(path.dirname(fileURLToPath(context.parentURL)), 'register.tsx');
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_CLAUDE) return { format: 'module', source: claudeCodeShim, shortCircuit: true };
    if (url === VIRTUAL_TESTING) return { format: 'module', source: testingShim, shortCircuit: true };
    if (url.startsWith('file://') && (url.endsWith('.ts') || url.endsWith('.tsx'))) {
      let source = fs.readFileSync(fileURLToPath(url), 'utf8');
      if (url.endsWith('.tsx')) source = transformBandJsx(source);
      const stripped = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: url });
      return { format: 'module', source: stripped, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

await import(pathToFileURL(testFile).href);

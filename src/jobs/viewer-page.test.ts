import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { CONTROL_TOOLS } from '../server/self-connector.js';
import { JobManager } from './manager.js';
import { runCommand } from './proc.js';
import { atomicWrite, JobStore } from './store.js';
import { fakeConnector, fixture, meta } from './test-helpers.js';
import { registerJobTools, type JobTool } from './tools.js';
import {
  EXPORT_FILES_CAP,
  EXPORT_FINAL_CAP,
  EXPORT_PATCH_CAP,
  exportPatchHtml,
  VIEWER_HTML,
} from './viewer-page.js';
import { createWorktree } from './worktree.js';

const HOSTILE =
  '</script><script>alert(1)</script><!-- <script> <img src=x onerror=alert(2)> \u2028&';
const section = (path: string, ...lines: string[]) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map(line => `+${line}`),
    '',
  ].join('\n');
const embedded = (html: string) =>
  JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1]!);
const scripts = (html: string) =>
  [...html.matchAll(/<script>(.*?)<\/script>/gs)].map(match => match[1]!);

test('the page is self-contained, inserts text only and offers no controls', () => {
  assert.doesNotMatch(
    VIEWER_HTML,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|srcdoc/
  );
  assert.doesNotMatch(VIEWER_HTML, /\beval\b|new Function|import\(|setInterval|setTimeout/);
  assert.doesNotMatch(VIEWER_HTML, /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/);
  assert.doesNotMatch(VIEWER_HTML, /https?:|\/\/[a-z0-9-]+\.|url\(|@import|<link|<img|<iframe/i);
  assert.doesNotMatch(VIEWER_HTML, /\b(src|href|action)=|createElement\('a'\)|el\('a'/);
  const [script, ...others] = scripts(VIEWER_HTML);
  assert.equal(others.length, 0);
  new Script(script!); // Parses.
  // Only read-only tools, and only the saved files the page may show.
  const called = [...script!.matchAll(/call\('(\w+)'/g)].map(match => match[1]!);
  assert.deepEqual([...new Set(called)].sort(), ['agent_list', 'agent_read', 'agent_status']);
  assert.ok(!called.some(name => (CONTROL_TOOLS as readonly string[]).includes(name)));
  assert.deepEqual(
    [...script!.matchAll(/jobId: jobId, name: '(\w+)'/g)].map(match => match[1]).sort(),
    ['final', 'patch', 'stat']
  );
  assert.doesNotMatch(script!, /stdout|stderr|reasoning|prompt|lastActivity|verbose/);
});

test('hostile job text cannot leave the embedded data', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    store.create(meta(f.home, { id: 'job-a', state: 'completed', label: HOSTILE }), 'SECRET');
    atomicWrite(store.path('job-a', 'stdout'), 'SECRET');
    atomicWrite(store.path('job-a', 'final'), HOSTILE);
    atomicWrite(store.path('job-a', 'patch'), section('<img onerror=x>.txt', HOSTILE));
    const result = exportPatchHtml(store, 'job-a');
    assert.deepEqual(result, { htmlPath: join(store.dir('job-a'), 'patch.html') });
    const html = readFileSync(result.htmlPath, 'utf8');
    const data = embedded(html);
    assert.equal(data.final, HOSTILE);
    assert.equal(data.status.label, HOSTILE);
    assert.equal(data.files[0].path, '<img onerror=x>.txt');
    assert.ok(data.files[0].text.includes(HOSTILE));
    // The markup is exactly the template's: nothing from the job reaches the HTML parser as a tag.
    const strip = (page: string) =>
      page
        .replace(/(id="data">).*?(<\/script>)/s, '$1$2')
        .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\n/, '');
    assert.equal(strip(html), strip(VIEWER_HTML));
    assert.ok(!/[<>&\u2028]/.test(/id="data">(.*?)<\/script>/s.exec(html)![1]!));
    assert.ok(!html.includes('SECRET'));
    // Only the page's own script may run in the standalone file.
    const hash = createHash('sha256').update(scripts(html)[0]!).digest('base64');
    assert.ok(html.includes(`default-src 'none'; script-src 'sha256-${hash}';`));
  } finally {
    f.cleanup();
  }
});

test('an export is capped and says what was cut', () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    store.create(meta(f.home, { id: 'job-a', state: 'completed' }), 'p');
    const long = 'x'.repeat(EXPORT_PATCH_CAP);
    atomicWrite(store.path('job-a', 'patch'), section('a.txt', long) + section('b.txt', 'b'));
    atomicWrite(store.path('job-a', 'final'), 'y'.repeat(EXPORT_FINAL_CAP + 1));
    const result = exportPatchHtml(store, 'job-a');
    assert.equal(result.htmlTruncated, true);
    const data = embedded(readFileSync(result.htmlPath, 'utf8'));
    assert.deepEqual(
      data.files.map((file: any) => [file.path, file.text.length, file.cut]),
      [
        ['a.txt', EXPORT_PATCH_CAP, true],
        ['b.txt', 0, true],
      ]
    );
    assert.match(data.note, /Cut at 1000000 characters.*2 file\(s\).*patch\.diff/);
    assert.deepEqual([data.final.length, data.finalCut], [EXPORT_FINAL_CAP, true]);

    const many = Array.from({ length: EXPORT_FILES_CAP + 3 }, (_, i) => section(`f${i}`, 'x'));
    atomicWrite(store.path('job-a', 'patch'), many.join(''));
    atomicWrite(store.path('job-a', 'final'), '');
    assert.equal(exportPatchHtml(store, 'job-a').htmlTruncated, true);
    const listed = embedded(readFileSync(result.htmlPath, 'utf8'));
    assert.equal(listed.files.length, EXPORT_FILES_CAP);
    assert.match(listed.note, /^3 more file\(s\) are not listed/);
  } finally {
    f.cleanup();
  }
});

test('agent_collect writes patch.html only when asked', async () => {
  const f = fixture();
  const manager = new JobManager(fakeConnector(f.script), f.config);
  try {
    await manager.initialize();
    const root = join(f.home, 'repo');
    mkdirSync(root);
    const git = (...args: string[]) => runCommand('git', args, root);
    await git('init');
    await git('config', 'user.email', 'agents-jobs-test@example.invalid');
    await git('config', 'user.name', 'Agent jobs tests');
    await git('config', 'core.autocrlf', 'false');
    await git('config', 'core.hooksPath', join(f.home, 'no-hooks'));
    writeFileSync(join(root, 'a.txt'), 'base\n');
    await git('add', '-A');
    await git('commit', '-m', 'base');
    const worktree = await createWorktree(root, 'html', 'html', 'codex', f.home);
    manager.store.create(meta(f.home, { id: 'job-a', state: 'completed', worktree }), 'p');
    writeFileSync(join(worktree.path, 'a.txt'), `${HOSTILE}\n`);
    const registry: JobTool[] = [];
    registerJobTools(registry, 'codex', manager);
    const collect = registry.find(tool => tool.name === 'agent_collect')!;
    const path = join(manager.store.dir('job-a'), 'patch.html');

    const plain = JSON.parse(await collect.execute({ jobId: 'job-a' }));
    assert.deepEqual(
      Object.keys(plain).filter(key => key.startsWith('html')),
      []
    );
    assert.equal(existsSync(path), false);

    const asked = JSON.parse(await collect.execute({ jobId: 'job-a', exportHtml: true }));
    assert.equal(asked.htmlPath, path);
    assert.ok(embedded(readFileSync(path, 'utf8')).files[0].text.includes(HOSTILE));

    // A failed export never hides the saved patch.
    const store = Object.assign(Object.create(manager.store), {
      path: () => join(f.home, 'missing', 'patch.diff'),
    });
    const broken = Object.assign(Object.create(manager), {
      store,
      collect: async () => ({ patchPath: 'saved', patch: '' }),
    });
    const other: JobTool[] = [];
    registerJobTools(other, 'codex', broken);
    const failed = JSON.parse(
      await other
        .find(tool => tool.name === 'agent_collect')!
        .execute({ jobId: 'job-a', exportHtml: true })
    );
    assert.equal(failed.patchPath, 'saved');
    assert.ok(failed.htmlError);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

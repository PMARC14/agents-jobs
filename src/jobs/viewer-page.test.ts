import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { runInNewContext, Script } from 'node:vm';
import { CONTROL_TOOLS } from '../server/self-connector.js';
import { JobViewError, PATCH_PARSE_LIMIT, readWhole } from './job-view.js';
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
    // Only the page's own script and style may run in the standalone file.
    const scriptHash = createHash('sha256').update(scripts(html)[0]!).digest('base64');
    const style = /<style>(.*?)<\/style>/s.exec(html)![1]!;
    const styleHash = createHash('sha256').update(style).digest('base64');
    assert.ok(
      html.includes(
        `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${styleHash}'; base-uri 'none'; form-action 'none'`
      )
    );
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

    // Export still works when collect removes both the worktree and its branch.
    rmSync(path, { force: true });
    const removed = JSON.parse(
      await collect.execute({ jobId: 'job-a', exportHtml: true, remove: 'worktree+branch' })
    );
    assert.equal(removed.htmlPath, path);
    assert.equal(existsSync(worktree.path), false);
    assert.equal((await git('branch', '--list', worktree.branch)).trim(), '');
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

test('readWhole validates jobId and export handles missing, binary, renamed and oversized files', () => {
  const f = fixture();
  try {
    assert.throws(() => readWhole(f.home, '../escape', 'patch'), JobViewError);
    assert.throws(() => readWhole(f.home, 'bad/id', 'final'), JobViewError);

    const store = new JobStore(f.home);
    const createdAt = Date.now() - 125_000;
    store.create(
      meta(f.home, {
        id: 'job-b',
        state: 'paused',
        parentJobId: 'job-parent',
        createdAt,
        finishedAt: undefined,
      }),
      'p'
    );
    const patchPath = store.path('job-b', 'patch');
    const htmlPath = join(store.dir('job-b'), 'patch.html');

    // Missing patch.diff fails instead of writing an empty page.
    rmSync(patchPath, { force: true });
    assert.throws(() => exportPatchHtml(store, 'job-b'), { code: 'ENOENT' });
    assert.equal(existsSync(htmlPath), false);

    // Binary hunk, rename, parentJobId, and elapsedSec for an unfinished job.
    atomicWrite(
      patchPath,
      [
        'diff --git a/old.txt b/new.txt',
        'similarity index 90%',
        'rename from old.txt',
        'rename to new.txt',
        '--- a/old.txt',
        '+++ b/new.txt',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        'diff --git a/img.bin b/img.bin',
        'new file mode 100644',
        'index 0000000..1111111',
        'GIT binary patch',
        'literal 4',
        'KcmZ',
        '',
      ].join('\n')
    );
    // Final text over PATCH_PARSE_LIMIT does not fail the export.
    const finalPath = store.path('job-b', 'final');
    const fd = openSync(finalPath, 'w');
    try {
      const prefix = 'y'.repeat(EXPORT_FINAL_CAP);
      writeSync(fd, prefix, 0, 'utf8');
      writeSync(fd, 'z', PATCH_PARSE_LIMIT, 'utf8');
    } finally {
      closeSync(fd);
    }
    const result = exportPatchHtml(store, 'job-b');
    assert.equal(result.htmlTruncated, true);
    const data = embedded(readFileSync(result.htmlPath, 'utf8'));
    assert.equal(data.status.parentJobId, 'job-parent');
    assert.ok(data.status.elapsedSec >= 120);
    assert.equal(data.final, 'y'.repeat(EXPORT_FINAL_CAP));
    assert.equal(data.finalCut, true);
    assert.deepEqual(
      data.files.map((file: any) => [file.path, file.oldPath, file.binary]),
      [
        ['new.txt', 'old.txt', false],
        ['img.bin', undefined, true],
      ]
    );

    // A patch over PATCH_PARSE_LIMIT fails cleanly.
    rmSync(htmlPath, { force: true });
    truncateSync(patchPath, PATCH_PARSE_LIMIT + 1);
    assert.throws(() => exportPatchHtml(store, 'job-b'), JobViewError);
    assert.equal(existsSync(htmlPath), false);
  } finally {
    f.cleanup();
  }
});

// Minimal fake DOM + host harness to execute the real viewer SCRIPT in node:vm.
function createFakeElement(tag: string, doc: any) {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(event: any) => void>>();
  let text = '';
  const node: any = {
    tagName: tag.toUpperCase(),
    className: '',
    type: '',
    hidden: false,
    disabled: false,
    open: false,
    tabIndex: -1,
    dataset: {},
    style: {
      vars: new Map<string, string>(),
      colorScheme: '',
      setProperty(k: string, v: string) {
        this.vars.set(k, v);
      },
    },
    children: [] as any[],
    parentNode: null as any,
    get isConnected() {
      return this.parentNode !== null;
    },
    get textContent() {
      return this.children.length ? this.children.map((c: any) => c.textContent).join('') : text;
    },
    set textContent(value: any) {
      text = String(value ?? '');
      this.children = [];
    },
    append(...items: any[]) {
      for (const item of items) {
        const child = typeof item === 'string' ? { textContent: item, parentNode: node } : item;
        child.parentNode = node;
        this.children.push(child);
      }
    },
    replaceChildren(...items: any[]) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      text = '';
      this.append(...items);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, String(v));
    },
    getAttribute(k: string) {
      return attrs.get(k);
    },
    addEventListener(type: string, fn: (event: any) => void) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type)!.push(fn);
    },
    dispatch(type: string, event: any = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    click() {
      this.dispatch('click');
    },
    focus() {
      doc.focused = this;
    },
    getBoundingClientRect() {
      return { height: 240 };
    },
  };
  return node;
}

function runViewer(html: string, options: { unframed?: boolean } = {}) {
  const byId = new Map<string, any>();
  const doc: any = {
    title: 'Agent jobs',
    focused: null,
    getElementById(id: string) {
      if (!byId.has(id)) {
        const node = createFakeElement(id === 'data' ? 'script' : 'div', doc);
        node.id = id;
        byId.set(id, node);
      }
      return byId.get(id);
    },
    createElement(tag: string) {
      return createFakeElement(tag, doc);
    },
    querySelectorAll(selector: string) {
      if (selector !== '[data-job]') return [];
      const found: any[] = [];
      const walk = (n: any) => {
        if (n.dataset?.job) found.push(n);
        for (const c of n.children || []) walk(c);
      };
      for (const root of byId.values()) walk(root);
      return found;
    },
  };
  doc.documentElement = createFakeElement('html', doc);
  const dataMatch = /<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)!;
  doc.getElementById('data').textContent = dataMatch[1]!;
  doc.getElementById('back').hidden = true;
  doc.getElementById('refresh').hidden = true;
  doc.getElementById('detail').hidden = true;
  doc.getElementById('nocalls').hidden = true;
  doc.getElementById('status').textContent = 'Waiting for the job list.';

  const sent: any[] = [];
  const winListeners = new Map<string, Array<(event: any) => void>>();
  const parent: any = {
    postMessage(message: any) {
      sent.push(JSON.parse(JSON.stringify(message)));
    },
  };
  const win: any = {
    parent: options.unframed ? undefined : parent,
    addEventListener(type: string, fn: (event: any) => void) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type)!.push(fn);
    },
  };
  if (options.unframed) win.parent = win;
  const fromHost = (data: any, source: any = parent) => {
    for (const fn of winListeners.get('message') || []) fn({ source, data });
  };
  const reply = (id: number, result: any, error?: any) =>
    fromHost({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) });
  const toolResult = (id: number, value: any, isError = false) =>
    reply(id, {
      isError,
      content: [{ type: 'text', text: isError ? String(value) : JSON.stringify(value) }],
    });
  const notify = (method: string, params: any = {}) => fromHost({ jsonrpc: '2.0', method, params });
  const flush = async (ticks = 10) => {
    for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const context = {
    document: doc,
    window: win,
    Map,
    Set,
    Promise,
    Date,
    Number,
    Array,
    Object,
    JSON,
    Math,
    String,
    ResizeObserver: class {
      observe() {}
    },
  };
  runInNewContext(scripts(html)[0]!, context);
  return {
    doc,
    win,
    parent,
    sent,
    fromHost,
    reply,
    toolResult,
    notify,
    flush,
    $: (id: string) => doc.getElementById(id),
  };
}

test('viewer script handles messages, out-of-order updates, nesting, stat cuts and pager', async () => {
  // Unframed live page posts nothing and guides the user.
  const unframed = runViewer(VIEWER_HTML, { unframed: true });
  assert.equal(unframed.sent.length, 0);
  assert.match(unframed.$('status').textContent, /MCP Apps host/);

  const app = runViewer(VIEWER_HTML);
  const initReq = app.sent.find(m => m.method === 'ui/initialize');
  assert.ok(initReq);

  // Wrong source is ignored; ping/teardown acknowledged; unknown method returns -32601.
  app.fromHost({ jsonrpc: '2.0', id: 9, method: 'ping', params: {} }, {});
  assert.equal(app.sent.filter(m => m.id === 9).length, 0);
  app.fromHost({ jsonrpc: '2.0', id: 10, method: 'ping', params: {} });
  app.fromHost({ jsonrpc: '2.0', id: 11, method: 'ui/resource-teardown', params: {} });
  app.fromHost({ jsonrpc: '2.0', id: 12, method: 'nope', params: {} });
  assert.deepEqual(app.sent.find(m => m.id === 10).result, {});
  assert.deepEqual(app.sent.find(m => m.id === 11).result, {});
  assert.equal(app.sent.find(m => m.id === 12).error.code, -32601);

  // Theme and CSS variables only accept --* keys.
  app.notify('ui/notifications/host-context-changed', {
    theme: 'dark',
    styles: { variables: { '--bg': '#000', color: 'red' } },
  });
  assert.equal(app.doc.documentElement.style.colorScheme, 'dark');
  assert.equal(app.doc.documentElement.style.vars.get('--bg'), '#000');
  assert.equal(app.doc.documentElement.style.vars.has('color'), false);

  // Deliver tool-result BEFORE ui/initialize resolves: buttons start disabled,
  // including parent/child, orphan, self-parent and a 2-cycle.
  const list = [
    { jobId: 'p', label: 'Parent', state: 'completed', connector: 'codex' },
    {
      jobId: 'c',
      label: 'Child',
      parentJobId: 'p',
      state: 'running',
      connector: 'agy',
      elapsedSec: 45,
    },
    { jobId: 'o', label: 'Orphan', parentJobId: 'missing', state: 'paused', connector: 'codex' },
    { jobId: 's', label: 'Self', parentJobId: 's', state: 'completed', connector: 'codex' },
    { jobId: 'x1', label: 'Cycle1', parentJobId: 'x2', state: 'completed', connector: 'codex' },
    { jobId: 'x2', label: 'Cycle2', parentJobId: 'x1', state: 'completed', connector: 'codex' },
  ];
  app.notify('ui/notifications/tool-result', {
    content: [{ type: 'text', text: JSON.stringify(list) }],
  });
  const buttons = () => app.doc.querySelectorAll('[data-job]');
  assert.deepEqual(
    buttons().map((b: any) => b.dataset.job),
    ['p', 'c', 'o', 's', 'x1', 'x2']
  );
  assert.ok(buttons().every((b: any) => b.disabled === true));
  assert.match(buttons().find((b: any) => b.dataset.job === 'o').textContent, /child of missing/);
  assert.equal(
    app.$('jobs').children[0].children[1].getAttribute('aria-label'),
    'Child jobs of Parent'
  );

  // Now ui/initialize resolves with serverTools: buttons re-render enabled.
  app.reply(initReq.id, { hostCapabilities: { serverTools: {} } });
  await app.flush();
  assert.ok(buttons().every((b: any) => b.disabled === false));
  assert.equal(app.$('refresh').hidden, false);

  // Non-array tool-result is ignored; tool-cancelled updates status.
  app.notify('ui/notifications/tool-result', { content: [{ type: 'text', text: '{"ok":true}' }] });
  assert.equal(buttons().length, 6);
  app.notify('ui/notifications/tool-cancelled', {});
  assert.match(app.$('status').textContent, /cancelled/);

  // tool-input accepts only a valid integer limit (1..100) without jobId.
  app.notify('ui/notifications/tool-input', { arguments: { limit: 15 } });
  app.notify('ui/notifications/tool-input', { arguments: { jobId: 'p', limit: 20000 } });
  app.notify('ui/notifications/tool-input', { arguments: { limit: 500 } });
  app.notify('ui/notifications/tool-input', { arguments: { limit: 2.5 } });
  app.notify('ui/notifications/tool-input', { arguments: {} });
  app.$('refresh').click();
  const listReq1 = app.sent.filter(m => m.method === 'tools/call').at(-1);
  assert.deepEqual(listReq1.params.arguments, { limit: 15 });

  // Overlapping refresh: earlier finish must not re-enable Refresh while newer is pending.
  app.$('refresh').click();
  const listReq2 = app.sent.filter(m => m.method === 'tools/call').at(-1);
  assert.equal(app.$('refresh').disabled, true);
  app.toolResult(listReq1.id, list);
  await app.flush();
  assert.equal(app.$('refresh').disabled, true);
  app.toolResult(listReq2.id, list);
  await app.flush();
  assert.equal(app.$('refresh').disabled, false);

  // Open a job while a list refresh is in flight: late list result must not clobber #status.
  app.$('refresh').click();
  const lateListReq = app.sent.filter(m => m.method === 'tools/call').at(-1);
  buttons()
    .find((b: any) => b.dataset.job === 'c')
    .click();
  await app.flush();
  const detailCalls = app.sent.filter(
    m => m.method === 'tools/call' && m.params.arguments.jobId === 'c'
  );
  assert.ok(detailCalls.length >= 3);

  app.toolResult(lateListReq.id, list);
  await app.flush();
  assert.equal(app.$('status').textContent, 'Loading\u2026');

  // Verify a late list error while a job is open does not overwrite #status either.
  app.$('back').click();
  app.$('refresh').click();
  const errListReq = app.sent.filter(m => m.method === 'tools/call').at(-1);
  buttons()
    .find((b: any) => b.dataset.job === 'c')
    .click();
  await app.flush();
  app.reply(errListReq.id, undefined, { message: 'boom' });
  await app.flush();
  assert.equal(app.$('status').textContent, 'Loading\u2026');
  const latestDetailCalls = app.sent.filter(
    m => m.method === 'tools/call' && m.params.arguments.jobId === 'c'
  );
  const statusReq = latestDetailCalls.filter(m => m.params.name === 'agent_status').at(-1);
  const statReq = latestDetailCalls
    .filter(m => m.params.name === 'agent_read' && m.params.arguments.name === 'stat')
    .at(-1);
  const finalReq = latestDetailCalls
    .filter(m => m.params.name === 'agent_read' && m.params.arguments.name === 'final')
    .at(-1);

  // Verify mid-line stat truncation trims to last complete line and stops on non-advancing page.
  const line = '1\t0\t' + 'a'.repeat(99990) + '.txt\n';
  const partialTail = '2\t1\tsrc/truncated';
  app.toolResult(statReq.id, {
    text: line + partialTail,
    nextOffset: line.length + partialTail.length,
    total: 150000,
  });
  app.toolResult(statusReq.id, {
    jobId: 'c',
    label: 'Child',
    state: 'running',
    connector: 'agy',
    parentJobId: 'p',
    elapsedSec: 90,
    verify: { passed: false },
  });
  app.toolResult(finalReq.id, { text: 'part1-', nextOffset: 6, total: 12 });
  await app.flush();

  assert.equal(app.doc.title, 'Child');
  const factsText = app.$('facts').textContent;
  assert.ok(!factsText.includes('Verify'));
  assert.ok(factsText.includes('Parentp'));
  assert.ok(factsText.includes('1 min so far'));
  assert.match(app.$('files').textContent, /1 file, \+1 \u22120/);
  assert.match(app.$('files').textContent, new RegExp(`cut at ${line.length - 1} of 150000`));
  assert.ok(!app.$('files').textContent.includes('src/truncated'));
  assert.match(app.$('status').textContent, /^Updated /);

  // Pager Show more appends next page and focuses the final <pre> (tabIndex -1).
  const moreBtn = app.$('final').children[0].children.find((n: any) => n.tagName === 'BUTTON');
  const finalPre = app.$('final').children[0].children.find((n: any) => n.tagName === 'PRE');
  assert.equal(finalPre.tabIndex, -1);
  moreBtn.click();
  assert.equal(app.doc.focused, finalPre);
  const finalReq2 = app.sent.filter(m => m.method === 'tools/call').at(-1);
  app.toolResult(finalReq2.id, { text: 'part2', nextOffset: 12, total: 12 });
  await app.flush();
  assert.equal(finalPre.textContent, 'part1-part2');

  // Non-advancing stat page stops without looping, and empty list renders "No jobs."
  app.$('back').click();
  assert.equal(app.doc.title, 'Agent jobs');
  app.notify('ui/notifications/tool-result', { content: [{ type: 'text', text: '[]' }] });
  assert.equal(app.$('jobs').textContent, 'No jobs.');

  const stuck = runViewer(VIEWER_HTML);
  stuck.reply(stuck.sent.find(m => m.method === 'ui/initialize').id, {
    hostCapabilities: { serverTools: {} },
  });
  stuck.notify('ui/notifications/tool-result', {
    content: [{ type: 'text', text: JSON.stringify([list[0]]) }],
  });
  await stuck.flush();
  stuck.doc.querySelectorAll('[data-job]')[0].click();
  await stuck.flush();
  const stuckCalls = stuck.sent.filter(m => m.method === 'tools/call');
  stuck.toolResult(stuckCalls.find(m => m.params.arguments.name === 'stat').id, {
    text: '1\t1\ta.txt\n2\t2\tpart',
    nextOffset: 0,
    total: 99,
  });
  stuck.toolResult(stuckCalls.find(m => m.params.name === 'agent_status').id, list[0]);
  stuck.reply(stuckCalls.find(m => m.params.arguments.name === 'final').id, undefined, {
    message: '',
  });
  await stuck.flush();
  assert.match(stuck.$('files').textContent, /1 file, \+1 \u22121/);
  assert.match(stuck.$('files').textContent, /cut at 9 of 99/);
  assert.match(stuck.$('final').textContent, /Error: the host refused the request/);
});

test('standalone exported page runs offline and shows cut notice on empty truncated files', async () => {
  const f = fixture();
  try {
    const store = new JobStore(f.home);
    store.create(
      meta(f.home, {
        id: 'job-s',
        label: 'Standalone',
        state: 'paused',
        parentJobId: 'job-p',
        createdAt: Date.now() - 65_000,
        finishedAt: undefined,
      }),
      'p'
    );
    atomicWrite(
      store.path('job-s', 'patch'),
      section('a.txt', 'x'.repeat(EXPORT_PATCH_CAP)) + section('b.txt', 'tail')
    );
    atomicWrite(store.path('job-s', 'final'), 'f'.repeat(EXPORT_FINAL_CAP + 5));
    const { htmlPath } = exportPatchHtml(store, 'job-s');
    const app = runViewer(readFileSync(htmlPath, 'utf8'));
    await app.flush();

    assert.equal(app.sent.length, 0);
    assert.equal(app.$('back').hidden, true);
    assert.equal(app.$('refresh').hidden, true);
    assert.equal(app.doc.title, 'Standalone');
    assert.ok(app.$('facts').textContent.includes('Parentjob-p'));
    assert.ok(app.$('facts').textContent.includes('1 min so far'));
    assert.ok(!app.$('facts').textContent.includes('Verify'));
    assert.match(app.$('final').textContent, /Cut here; the rest is in final\.txt\./);
    assert.match(app.$('status').textContent, /^Exported /);

    // Expanding b.txt (text: '', cut: true) must show the cut notice, not "No text in this patch."
    const bDetails = app.$('files').children.filter((n: any) => n.tagName === 'DETAILS')[1];
    bDetails.open = true;
    bDetails.dispatch('toggle');
    await app.flush();
    assert.equal(bDetails.children[1].textContent, 'Cut here; the rest is in patch.diff.');
    assert.ok(!bDetails.textContent.includes('No text in this patch.'));
  } finally {
    f.cleanup();
  }
});

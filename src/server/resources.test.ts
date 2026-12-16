import { test } from 'node:test';
import assert from 'node:assert/strict';
import spawn from 'cross-spawn';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, meta } from '../jobs/test-helpers.js';
import { JobStore, atomicWrite } from '../jobs/store.js';
import { splitPatch } from '../jobs/patch-view.js';
import { MODERN_PROTOCOL } from './mcp-tasks.js';
import {
  RECENT_JOBS,
  ResourceNotFound,
  RESOURCE_CAP,
  listResources,
  readResource,
  resourceTemplates,
} from './resources.js';

const BINARY = [
  'diff --git a/logo.png b/logo.png',
  'new file mode 100644',
  'index 0000000..1111111',
  'GIT binary patch',
  'literal 1234',
  'zcmV-b0MH9Q5Gjts1ONa40RR91',
  '',
  'literal 0',
  'HcmV?d00001',
  '',
].join('\n');
const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' one',
  '-two',
  '+TWO',
  '+three',
  'diff --git a/docs/my file.md b/docs/my file.md',
  'index 333..444 100644',
  '--- a/docs/my file.md',
  '+++ b/docs/my file.md',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  BINARY.trimEnd(),
  '',
].join('\n');

function seed(home: string) {
  const store = new JobStore(home);
  const add = (id: string, createdAt: number, extra: object = {}) => {
    const job = meta(home, { id, state: 'completed', createdAt, label: `job ${id}`, ...extra });
    store.create({ ...job, seq: undefined }, 'SECRET PROMPT');
    atomicWrite(join(store.dir(id), 'meta.json'), JSON.stringify({ seq: 3, ...job })); // create() derives seq itself.
    atomicWrite(store.path(id, 'stdout'), 'SECRET STDOUT');
    atomicWrite(store.path(id, 'stderr'), 'SECRET STDERR');
    atomicWrite(store.path(id, 'reasoning'), 'SECRET REASONING');
  };
  return { store, add };
}

const snapshot = (home: string, ids: string[]) =>
  Object.fromEntries(
    ids.map(id => {
      const dir = join(home, 'jobs', id);
      return [
        id,
        readdirSync(dir)
          .sort()
          .map(name => [name, readFileSync(join(dir, name), 'utf8')]),
      ];
    })
  );

test('resource list is bounded to the recent jobs and omits private outputs', () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    for (let i = 0; i < RECENT_JOBS + 10; i++) add(`job-${i}`, 1000 + i);
    atomicWrite(store.path('job-34', 'final'), 'answer');
    atomicWrite(store.path('job-34', 'patch'), PATCH);
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = listResources(store, cursor);
      pages.push(page);
      assert.deepEqual([page.ttlMs, page.cacheScope], [0, 'private']);
      cursor = (page as { nextCursor?: string }).nextCursor;
    } while (cursor);
    const uris = pages.flatMap(page => page.resources.map(resource => resource.uri));
    assert.equal(uris[0], 'agents://jobs');
    const jobIds = new Set(uris.slice(1).map(uri => uri.split('/')[3]));
    assert.equal(jobIds.size, RECENT_JOBS);
    assert.ok(jobIds.has('job-34') && !jobIds.has('job-9'));
    assert.ok(uris.includes('agents://jobs/job-34/final'));
    assert.ok(uris.includes('agents://jobs/job-34/stat'));
    assert.ok(uris.includes('agents://jobs/job-34/patch'));
    assert.ok(!uris.includes('agents://jobs/job-33/final'), 'empty artifacts are not listed');
    assert.ok(!uris.some(uri => /stdout|stderr|prompt|reasoning/.test(uri)));
    assert.throws(() => listResources(store, '../x'), /Invalid cursor/);
    assert.deepEqual(
      resourceTemplates.map(template => template.uriTemplate),
      [
        'agents://jobs/{id}/status',
        'agents://jobs/{id}/stat',
        'agents://jobs/{id}/patch',
        'agents://jobs/{id}/final',
        'agents://jobs/{id}/patch/{file}',
      ]
    );
  } finally {
    f.cleanup();
  }
});

test('reads cover every artifact, strip binary hunks and never leak private files', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-a', 5);
    atomicWrite(store.path('job-a', 'final'), 'the answer');
    atomicWrite(store.path('job-a', 'patch'), PATCH);
    const text = async (uri: string) => (await readResource(store, uri)).contents[0]!.text;
    const index = JSON.parse(await text('agents://jobs'));
    assert.equal(index[0].jobId, 'job-a');
    const status = JSON.parse(await text('agents://jobs/job-a/status'));
    assert.equal(status.state, 'completed');
    assert.equal(status.seq, 3);
    assert.equal(await text('agents://jobs/job-a/final'), 'the answer');
    const stat = await text('agents://jobs/job-a/stat');
    assert.match(stat, /^2\t1\tsrc\/a\.ts$/m);
    assert.match(stat, /^-\t-\tlogo\.png$/m);
    atomicWrite(store.path('job-a', 'stat'), '9\t9\tsaved.txt\n');
    assert.equal(await text('agents://jobs/job-a/stat'), '9\t9\tsaved.txt\n');
    atomicWrite(store.path('job-a', 'stat'), '');
    const patch = await text('agents://jobs/job-a/patch');
    assert.match(patch, /\+TWO/);
    assert.equal(patch, PATCH, 'the whole patch is served raw, as agent_read pages it');
    const one = await text(`agents://jobs/job-a/patch/${encodeURIComponent('docs/my file.md')}`);
    assert.match(one, /^diff --git a\/docs\/my file\.md/);
    assert.ok(!one.includes('src/a.ts'));
    assert.match(
      await text('agents://jobs/job-a/patch/logo.png'),
      /^Binary file logo\.png changed \(new size 1234 bytes\)\n$/
    );
    for (const uri of [
      'agents://jobs',
      'agents://jobs/job-a/status',
      'agents://jobs/job-a/patch',
    ]) {
      assert.ok(!/SECRET/.test(await text(uri)));
    }
    const read = await readResource(store, 'agents://jobs/job-a/status');
    assert.equal(read.contents[0]!.mimeType, 'application/json');
    assert.deepEqual([read.ttlMs, read.cacheScope], [0, 'private']);
  } finally {
    f.cleanup();
  }
});

test('large final and patch reads are capped with a pointer to agent_read', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-big', 5);
    atomicWrite(store.path('job-big', 'final'), 'x'.repeat(RESOURCE_CAP + 500));
    const lines = Array.from({ length: 9000 }, (_, i) => `+line ${i}`);
    atomicWrite(
      store.path('job-big', 'patch'),
      [
        'diff --git a/big.txt b/big.txt',
        '--- a/big.txt',
        '+++ b/big.txt',
        '@@ -0,0 +1 @@',
        ...lines,
      ].join('\n')
    );
    for (const [artifact, name] of [
      ['final', 'final'],
      ['patch', 'patch'],
    ]) {
      const out = (await readResource(store, `agents://jobs/job-big/${artifact}`)).contents[0]!
        .text;
      const [body, footer] = out.split('\n\n[truncated');
      assert.equal(body!.length, RESOURCE_CAP);
      assert.match(footer!, new RegExp(`agent_read \\{jobId: "job-big", name: "${name}"`));
    }
  } finally {
    f.cleanup();
  }
});

test('a truncated single-file read points agent_read at that file', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-big', 5);
    const lines = Array.from({ length: 9000 }, (_, i) => `+line ${i}`);
    atomicWrite(
      store.path('job-big', 'patch'),
      [
        'diff --git a/big.txt b/big.txt',
        '--- a/big.txt',
        '+++ b/big.txt',
        '@@ -0,0 +1 @@',
        ...lines,
      ].join('\n')
    );
    const out = (await readResource(store, 'agents://jobs/job-big/patch/big.txt')).contents[0]!
      .text;
    assert.match(
      out,
      /agent_read \{jobId: "job-big", name: "patch", file: "big\.txt", offset: 65536\}/
    );
  } finally {
    f.cleanup();
  }
});

test('forged, traversing and case-variant URIs are rejected', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-a', 5);
    add('Job-Upper', 6);
    atomicWrite(store.path('job-a', 'patch'), PATCH);
    const reject = (uri: string, pattern: RegExp) =>
      assert.rejects(readResource(store, uri), pattern, uri);
    for (const uri of [
      'agents://jobs/..%2F..%2Fx/status',
      'agents://jobs/../status',
      'agents://jobs/job-a/prompt',
      'agents://jobs/job-a/stdout',
      'agents://jobs/job-a/reasoning',
      'agents://jobs/job-a/status/extra',
      'agents://jobs/job-a/final/x',
      'agents://jobs/job-a/status?x=1',
      'agents://jobs/job-a/patch#frag',
      'agents://jobs/job-a/patch/',
      'agents://jobs/job-a/patch/a b',
      'agents://jobs/job-a/patch/src/a.ts',
      `agents://jobs/job-a/patch/${'a'.repeat(1025)}`,
      'agents://jobs/job-a/patch/%00',
      'agents://jobs/job-a/patch/%E0%A4',
      'agents://jobs//status',
      'agents://JOBS/job-a/status',
      'AGENTS://jobs',
      'agents://jobs/',
      'file:///etc/passwd',
      'agents://jobs/job a/status',
    ])
      await reject(uri, /Unsupported resource URI|Malformed|Invalid file/);
    await reject('agents://jobs/JOB-A/status', /Unknown job/);
    await reject('agents://jobs/job-upper/status', /Unknown job/);
    await reject('agents://jobs/missing/status', /Unknown job/);
    // A name that is not in the parsed headers is never turned into a path.
    for (const file of [
      '..%2F..%2Fmeta.json',
      '..%5C..%5Cmeta.json',
      'meta.json',
      'src%2F',
      'a.ts',
    ])
      await reject(`agents://jobs/job-a/patch/${file}`, /No such file/);
    assert.deepEqual(
      splitPatch(PATCH).map(section => section.path),
      ['src/a.ts', 'docs/my file.md', 'logo.png']
    );
    await readResource(store, 'agents://jobs/Job-Upper/status'); // Exact case still works.
  } finally {
    f.cleanup();
  }
});

test('reads leave every job file, the collect state and the watch seq untouched', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-a', 5, { state: 'running', seq: 7 });
    atomicWrite(store.path('job-a', 'final'), 'partial');
    atomicWrite(store.path('job-a', 'patch'), PATCH);
    const before = snapshot(f.home, ['job-a']);
    for (const artifact of ['status', 'stat', 'patch', 'final'])
      await readResource(store, `agents://jobs/job-a/${artifact}`);
    await readResource(store, 'agents://jobs');
    await readResource(store, 'agents://jobs/job-a/patch/logo.png');
    listResources(store);
    assert.deepEqual(snapshot(f.home, ['job-a']), before);
    assert.ok(!readdirSync(store.dir('job-a')).includes('collected'));
    assert.equal(store.get('job-a').seq, 7);
  } finally {
    f.cleanup();
  }
});

test('pagination covers 101 resources in pages of 50, 50 and 1 without repeats', () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    for (let i = 0; i < RECENT_JOBS + 5; i++) {
      add(`job-${String(i).padStart(2, '0')}`, 1000 + i);
      atomicWrite(store.path(`job-${String(i).padStart(2, '0')}`, 'final'), 'a');
      atomicWrite(store.path(`job-${String(i).padStart(2, '0')}`, 'patch'), PATCH);
    }
    const sizes: number[] = [];
    const uris: string[] = [];
    let cursor: string | undefined;
    do {
      const page = listResources(store, cursor) as {
        resources: { uri: string }[];
        nextCursor?: string;
      };
      sizes.push(page.resources.length);
      uris.push(...page.resources.map(resource => resource.uri));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(sizes, [50, 50, 1]);
    assert.equal(new Set(uris).size, 101);
    assert.deepEqual(uris.slice(0, 5), [
      'agents://jobs',
      'agents://jobs/job-29/status',
      'agents://jobs/job-29/final',
      'agents://jobs/job-29/stat',
      'agents://jobs/job-29/patch',
    ]);
    assert.equal(uris.at(-1), 'agents://jobs/job-05/patch');
  } finally {
    f.cleanup();
  }
});

test('the whole-patch footer offset matches agent_read even with a binary section', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-a', 5);
    const big = [
      BINARY.trimEnd(),
      'diff --git a/big.txt b/big.txt',
      '--- a/big.txt',
      '+++ b/big.txt',
      '@@ -0,0 +1 @@',
      ...Array.from({ length: 9000 }, (_, i) => `+line ${i}`),
    ].join('\n');
    atomicWrite(store.path('job-a', 'patch'), big);
    const out = (await readResource(store, 'agents://jobs/job-a/patch')).contents[0]!.text;
    const [body, tail] = out.split('\n\n[truncated');
    assert.equal(body, big.slice(0, RESOURCE_CAP));
    assert.match(tail!, new RegExp(`of ${big.length} characters.*name: "patch", offset: 65536`));
    const page = await store.page('job-a', 'patch', RESOURCE_CAP, 20);
    assert.equal(page.text, big.slice(RESOURCE_CAP, RESOURCE_CAP + 20));
    // Beyond one read's reach the exact total is left out; the offset still lines up.
    atomicWrite(store.path('job-a', 'patch'), big + '\n+' + 'x'.repeat(400000));
    const huge = (await readResource(store, 'agents://jobs/job-a/patch')).contents[0]!.text;
    assert.match(huge, /truncated at 65536 characters; .*offset: 65536\}\]$/);
    assert.ok(huge.startsWith(big.slice(0, RESOURCE_CAP)));
  } finally {
    f.cleanup();
  }
});

test('stat prefers stat.txt and never refuses it because of the patch size', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-a', 5);
    atomicWrite(store.path('job-a', 'patch'), Buffer.alloc(64 * 1024 * 1024 + 10, 'a'));
    const stat = (id: string) => readResource(store, `agents://jobs/${id}/stat`);
    await assert.rejects(stat('job-a'), /larger than/); // No saved stat: parsing is refused.
    atomicWrite(store.path('job-a', 'stat'), '1\t2\tx.ts\n');
    assert.equal((await stat('job-a')).contents[0]!.text, '1\t2\tx.ts\n');
    await assert.rejects(readResource(store, 'agents://jobs/job-a/patch/x.ts'), error => {
      assert.equal((error as { code: number }).code, -32602);
      return true;
    });
    const head = (await readResource(store, 'agents://jobs/job-a/patch')).contents[0]!.text;
    assert.ok(head.startsWith('aaaa') && head.includes('truncated at 65536'));
  } finally {
    f.cleanup();
  }
});

test('missing artifacts are not found and internal errors are sanitized', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-a', 5);
    add('job-bad', 6);
    rmSync(store.path('job-a', 'patch'));
    rmSync(store.path('job-a', 'final'));
    for (const artifact of ['patch', 'final', 'stat', 'patch/x.ts'])
      await assert.rejects(readResource(store, `agents://jobs/job-a/${artifact}`), error => {
        assert.ok(error instanceof ResourceNotFound, artifact);
        assert.ok(!error.message.includes(f.home));
        return true;
      });
    rmSync(store.dir('job-a'), { recursive: true, force: true }); // Pruned.
    await assert.rejects(readResource(store, 'agents://jobs/job-a/status'), ResourceNotFound);
    writeFileSync(join(store.dir('job-bad'), 'meta.json'), '{ not json');
    await assert.rejects(readResource(store, 'agents://jobs/job-bad/status'), error => {
      assert.equal((error as { code: number }).code, -32603);
      assert.equal((error as Error).message.includes(f.home), false);
      assert.ok(!/JSON|position/.test((error as Error).message));
      return true;
    });
  } finally {
    f.cleanup();
  }
});

test('a store failure while listing returns a generic error without paths', () => {
  const f = fixture();
  try {
    const { store } = seed(f.home);
    store.peek = () => {
      throw Object.assign(new Error(`EACCES: scandir ${f.home}/private/jobs`), { code: 'EACCES' });
    };
    assert.throws(
      () => listResources(store),
      error => {
        assert.equal((error as { code: number }).code, -32603);
        assert.ok(!/EACCES|scandir|private/.test((error as Error).message));
        assert.ok(!(error as Error).message.includes(f.home));
        return true;
      }
    );
    assert.throws(() => listResources(store, 'nope'), /Invalid cursor/);
  } finally {
    f.cleanup();
  }
});

test('job metadata is bounded and the JSON stays valid', async () => {
  const f = fixture();
  try {
    const { store, add } = seed(f.home);
    add('job-a', 5, { label: 'L'.repeat(70000), model: 'm'.repeat(5000) });
    const status = (await readResource(store, 'agents://jobs/job-a/status')).contents[0]!.text;
    assert.ok(status.length < 2000);
    assert.equal(JSON.parse(status).label.length, 203);
    const index = (await readResource(store, 'agents://jobs')).contents[0]!.text;
    assert.ok(index.length < RESOURCE_CAP && Array.isArray(JSON.parse(index)));
    const names = (listResources(store).resources as { name: string }[]).map(r => r.name);
    assert.ok(names.every(name => name.length < 300));
  } finally {
    f.cleanup();
  }
});

// Over stdio in both protocol dialects.
for (const era of ['legacy', 'modern'] as const) {
  test(`resources work through the server in the ${era} dialect`, async () => {
    const f = fixture();
    const { store, add } = seed(f.home);
    add('job-a', 5, { seq: 4 });
    atomicWrite(store.path('job-a', 'final'), 'the answer');
    atomicWrite(store.path('job-a', 'patch'), PATCH);
    const before = snapshot(f.home, ['job-a']);
    const bootstrap = `
      const { jobManagers } = await import(${JSON.stringify(new URL('./tools.js', import.meta.url).href)});
      const { fakeConnector } = await import(${JSON.stringify(new URL('../jobs/test-helpers.js', import.meta.url).href)});
      for (const [id, manager] of Object.entries(jobManagers)) {
        Object.assign(manager, { connector: fakeConnector(${JSON.stringify(f.script)}, id) });
        manager.config.wakeHold = false;
      }
      await import(${JSON.stringify(new URL('./index.js', import.meta.url).href)});
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
      env: { ...process.env, AGENTS_JOBS_HOME: f.home, AGENTS_JOBS_MAX: '1' },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    let stderr = '';
    child.stderr!.on('data', chunk => (stderr += String(chunk)));
    child.stdin!.on('error', () => {});
    child.stdout!.setEncoding('utf8');
    const waiting = new Map<number, (message: any) => void>();
    let buffer = '';
    child.stdout!.on('data', chunk => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
      }
    });
    let nextId = 0;
    const modernMeta = {
      'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
      'io.modelcontextprotocol/clientInfo': { name: 'resources-test', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const raw = (method: string, params: any = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => reject(new Error(`Timed out: ${method}\n${stderr}`)), 30000);
        waiting.set(id, message => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin!.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            params:
              era === 'modern' && method !== 'initialize'
                ? { ...params, _meta: modernMeta }
                : params,
          }) + '\n'
        );
      });
    try {
      const init = await raw(
        era === 'legacy' ? 'initialize' : 'server/discover',
        era === 'legacy'
          ? {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'resources-test', version: '1' },
            }
          : {}
      );
      assert.deepEqual(init.result.capabilities.resources, {});
      if (era === 'legacy')
        child.stdin!.write(
          JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
        );
      const cacheable = (result: any) => {
        assert.equal(result.ttlMs, 0);
        assert.equal(result.cacheScope, 'private');
        if (era === 'modern') assert.equal(result.resultType, 'complete');
      };
      const list = (await raw('resources/list')).result;
      cacheable(list);
      assert.ok(list.resources.some((r: any) => r.uri === 'agents://jobs/job-a/patch'));
      const templates = (await raw('resources/templates/list')).result;
      cacheable(templates);
      assert.equal(templates.resourceTemplates.length, 5);
      const read = (await raw('resources/read', { uri: 'agents://jobs/job-a/patch' })).result;
      cacheable(read);
      assert.equal(read.contents[0].text, PATCH);
      const one = (await raw('resources/read', { uri: 'agents://jobs/job-a/patch/logo.png' }))
        .result;
      assert.match(one.contents[0].text, /Binary file logo\.png changed \(new size 1234 bytes\)/);
      const status = (await raw('resources/read', { uri: 'agents://jobs/job-a/status' })).result;
      assert.equal(JSON.parse(status.contents[0].text).seq, 4);
      const bad = await raw('resources/read', { uri: 'agents://jobs/job-a/prompt' });
      assert.equal(bad.error.code, -32602);
      const missing = await raw('resources/read', { uri: 'agents://jobs/nope/status' });
      assert.equal(missing.error.code, era === 'legacy' ? -32002 : -32602);
      assert.ok(!/[A-Za-z]:\\|jobs/.test(missing.error.message.replace('agents://jobs', '')));
      const subscribe = await raw('resources/subscribe', { uri: 'agents://jobs/job-a/status' });
      assert.ok(subscribe.error, 'subscriptions are not offered');
      assert.deepEqual(snapshot(f.home, ['job-a']), before);
    } finally {
      child.stdin!.end();
      await exited;
      f.cleanup();
    }
  });
}

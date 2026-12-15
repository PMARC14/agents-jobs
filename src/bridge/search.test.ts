import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fixture, meta } from '../jobs/test-helpers.js';
import { JobStore } from '../jobs/store.js';
import { createBridge } from './agent-bridge.js';
import { MAX_OUTPUT_BYTES, formatSearch, readInside, searchFiles } from './search.js';

function write(root: string, file: string, content: string | Buffer) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

function withTree(files: Record<string, string | Buffer>, run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'agy-search-'));
  try {
    for (const [file, content] of Object.entries(files)) write(root, file, content);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SOURCES = {
  'README.md': 'needle in the readme\n',
  'src/a.ts': 'const x = 1;\r\nconst needle = 2;\r\n// needle again\r\n',
  'src/lib/b.ts': 'export const needle = 3;\n',
  'docs/guide.md': 'no match here\n',
};

test('search returns path:line: text matches, breadth-first and sorted', () => {
  withTree(SOURCES, root => {
    assert.deepEqual(searchFiles(root, { pattern: 'needle' }), {
      matches: [
        'README.md:1: needle in the readme',
        'src/a.ts:2: const needle = 2;',
        'src/a.ts:3: // needle again',
        'src/lib/b.ts:1: export const needle = 3;',
      ],
      truncated: false,
    });
    assert.deepEqual(searchFiles(root, { pattern: '^const \\w+ = \\d;$' }).matches, [
      'src/a.ts:1: const x = 1;',
      'src/a.ts:2: const needle = 2;',
    ]);
    assert.equal(
      formatSearch(searchFiles(root, { pattern: 'absent' })),
      'No matches.\ntruncated: false'
    );
    assert.throws(() => searchFiles(root, { pattern: '(' }), /Invalid regular expression/);
  });
});

test('search narrows by path and glob', () => {
  withTree(SOURCES, root => {
    const files = (options: { path?: string; glob?: string }) => [
      ...new Set(
        searchFiles(root, { pattern: 'needle', ...options }).matches.map(m => m.split(':')[0])
      ),
    ];
    assert.deepEqual(files({ glob: '*.ts' }), ['src/a.ts', 'src/lib/b.ts']);
    assert.deepEqual(files({ glob: 'src/*.ts' }), ['src/a.ts']);
    assert.deepEqual(files({ glob: 'src/**/*.ts' }), ['src/a.ts', 'src/lib/b.ts']);
    assert.deepEqual(files({ glob: '*.{md,txt}' }), ['README.md']);
    assert.deepEqual(files({ path: 'src/lib' }), ['src/lib/b.ts']);
    assert.deepEqual(files({ path: 'src/a.ts' }), ['src/a.ts']);
    assert.deepEqual(files({ path: join(root, 'src') }), ['src/a.ts', 'src/lib/b.ts']);
    assert.deepEqual(files({ path: 'src', glob: '*.md' }), []);
  });
});

test('search rejects paths outside the working folder and never follows links', () => {
  withTree(
    {
      'work/inside.txt': 'needle inside\n',
      'outside/secret.txt': 'needle secret\n',
      'work-sibling/s.txt': 'needle\n',
    },
    base => {
      const root = join(base, 'work');
      for (const path of [
        '..',
        '../outside',
        '../outside/secret.txt',
        '../work-sibling',
        join(base, 'outside'),
        'sub/../../outside',
      ])
        assert.throws(
          () => searchFiles(root, { pattern: 'needle', path }),
          /outside the working folder/,
          path
        );
      const link = join(root, 'linked');
      symlinkSync(join(base, 'outside'), link, 'junction');
      try {
        assert.deepEqual(searchFiles(root, { pattern: 'needle' }).matches, [
          'inside.txt:1: needle inside',
        ]);
        for (const path of ['linked', 'linked/secret.txt'])
          assert.throws(
            () => searchFiles(root, { pattern: 'needle', path }),
            /symlink or junction/,
            path
          );
      } finally {
        unlinkSync(link);
      }
    }
  );
});

test('search skips the file map folders, binary files and files over 1 MiB', () => {
  withTree(
    {
      'kept.txt': 'needle\n',
      'node_modules/x/index.js': 'needle\n',
      '.git/HEAD': 'needle\n',
      'dist/index.js': 'needle\n',
      'deep/coverage/report.txt': 'needle\n',
      'image.bin': Buffer.from('needle\0needle\n'),
      'large.txt': `needle\n${'x'.repeat(1024 * 1024)}`,
    },
    root => {
      assert.deepEqual(searchFiles(root, { pattern: 'needle' }), {
        matches: ['kept.txt:1: needle'],
        truncated: false,
      });
      for (const path of ['node_modules', 'node_modules/x/index.js', '.git/HEAD'])
        assert.throws(() => searchFiles(root, { pattern: 'needle', path }), /never searched/, path);
      for (const path of ['image.bin', 'large.txt'])
        assert.deepEqual(searchFiles(root, { pattern: 'needle', path }).matches, [], path);
    }
  );
});

const windows = { skip: process.platform !== 'win32' };

test('search refuses a skipped folder above a file that shares its name', () => {
  withTree(
    {
      'dist/dist': 'needle\n',
      'dist/other.txt': 'needle\n',
      'src/dist': 'needle\n',
      'src/node_modules/x.js': 'needle\n',
    },
    root => {
      for (const path of ['dist/dist', 'dist/other.txt', 'src/node_modules/x.js'])
        assert.throws(() => searchFiles(root, { pattern: 'needle', path }), /never searched/, path);
      // A skipped name as the last segment is allowed only for a file.
      assert.deepEqual(searchFiles(root, { pattern: 'needle', path: 'src/dist' }).matches, [
        'src/dist:1: needle',
      ]);
    }
  );
});

test(
  'search matches skipped folder names case-insensitively with trailing dots and spaces',
  windows,
  () => {
    withTree(
      {
        '.git/config': 'needle\n',
        'node_modules/x.js': 'needle\n',
        'ok.txt': 'needle\n',
        'deep/Build/a.txt': 'needle\n',
        'deep/Dist/a.txt': 'needle\n',
      },
      root => {
        for (const path of [
          '.GIT/config',
          '.GIT',
          '.git.',
          '.git ',
          '.git. .',
          'NODE_MODULES',
          'Node_Modules/x.js',
          'node_modules./x.js',
        ])
          assert.throws(
            () => searchFiles(root, { pattern: 'needle', path }),
            /never searched/,
            path
          );
        assert.deepEqual(searchFiles(root, { pattern: 'needle' }).matches, ['ok.txt:1: needle']);
      }
    );
  }
);

test('search refuses a skipped folder reached by its 8.3 short name', windows, () => {
  withTree(
    { 'node_modules/x.js': 'needle\n', '.git/config': 'needle\n', 'ok.txt': 'needle\n' },
    root => {
      // Short names depend on the volume; check only the ones this one made.
      const shorts = ['NODE_M~1', 'GIT~1'].filter(name => existsSync(join(root, name)));
      for (const name of shorts) {
        assert.throws(
          () => searchFiles(root, { pattern: 'needle', path: name }),
          /never searched/,
          name
        );
        assert.throws(
          () =>
            searchFiles(root, {
              pattern: 'needle',
              path: `${name}/${name === 'GIT~1' ? 'config' : 'x.js'}`,
            }),
          /never searched/,
          name
        );
      }
    }
  );
});

test('search caps result lines, line length and total bytes, and reports truncation', () => {
  withTree(
    { 'many.txt': 'needle\n'.repeat(600), 'wide/long.txt': `${'w'.repeat(2000)}\n`.repeat(400) },
    root => {
      const lines = (maxResults?: number) => searchFiles(root, { pattern: 'needle', maxResults });
      assert.equal(lines().matches.length, 100);
      assert.equal(lines().truncated, true);
      assert.equal(lines(3).matches.length, 3);
      assert.equal(lines(10000).matches.length, 500, 'maxResults is clamped');
      assert.equal(lines(10000).truncated, true);
      const wide = searchFiles(root, { pattern: 'w', path: 'wide', maxResults: 500 });
      assert.equal(wide.truncated, true);
      assert.ok(wide.matches.length < 400);
      assert.ok(Buffer.byteLength(wide.matches.join('\n')) <= 64 * 1024);
      assert.ok(wide.matches[0].length < 600 && wide.matches[0].endsWith('…'));
    }
  );
  withTree({ 'exact.txt': 'needle\n'.repeat(3) }, root => {
    assert.equal(searchFiles(root, { pattern: 'needle', maxResults: 3 }).truncated, false);
  });
});

test('search times out inside a backtracking regex and keeps earlier matches', () => {
  withTree({ 'a.txt': 'aaaa!\n', 'b.txt': `${'a'.repeat(64)}!\n` }, root => {
    const started = Date.now();
    const result = searchFiles(root, { pattern: '^aaaa!$|^(a+)+$' }, { timeoutMs: 500 });
    assert.deepEqual(result, { matches: ['a.txt:1: aaaa!'], truncated: true });
    assert.ok(Date.now() - started < 10000);
  });
});

async function peer(home: string, id: string) {
  const server = createBridge(home, id);
  const client = new Client({ name: 'fake', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('the bridge offers search_files to agy read jobs and searches their cwd', async () => {
  const f = fixture();
  const cwd = join(f.home, 'work');
  write(cwd, 'src/a.ts', 'needle\n');
  const job = meta(f.home, {
    id: 'agy-read',
    connector: 'agy',
    mode: 'read',
    state: 'running',
    cwd,
  });
  new JobStore(f.home).create(job, 'fake');
  const p = await peer(f.home, job.id);
  try {
    assert.ok((await p.client.listTools()).tools.some(t => t.name === 'search_files'));
    const found: any = await p.client.callTool({
      name: 'search_files',
      arguments: { pattern: 'needle' },
    });
    assert.equal(found.content[0].text, 'src/a.ts:1: needle\ntruncated: false');
    const escaped: any = await p.client.callTool({
      name: 'search_files',
      arguments: { pattern: 'needle', path: '..' },
    });
    assert.equal(escaped.isError, true);
    assert.match(escaped.content[0].text, /outside the working folder/);
  } finally {
    await p.close();
    f.cleanup();
  }
});

test('the bridge hides and refuses search_files for every other job', async () => {
  const f = fixture();
  const store = new JobStore(f.home);
  const others = [
    { connector: 'agy', mode: 'write' },
    { connector: 'agy', mode: 'trusted' },
    { connector: 'agy', mode: 'full' },
    { connector: 'codex', mode: 'read' },
    { connector: 'claude', mode: 'read' },
  ] as const;
  try {
    for (const other of others) {
      const job = meta(f.home, {
        id: `${other.connector}-${other.mode}`,
        state: 'running',
        ...other,
      });
      store.create(job, 'fake');
    }
    mkdirSync(join(f.home, 'jobs', 'no-meta'), { recursive: true });
    for (const id of [...others.map(o => `${o.connector}-${o.mode}`), 'no-meta']) {
      const p = await peer(f.home, id);
      try {
        assert.deepEqual(
          (await p.client.listTools()).tools.map(t => t.name),
          ['ask_orchestrator', 'report_progress'],
          id
        );
        await assert.rejects(
          p.client.callTool({ name: 'search_files', arguments: { pattern: '.' } }),
          /only to agy read jobs/,
          id
        );
      } finally {
        await p.close();
      }
    }
  } finally {
    f.cleanup();
  }
});

test('search refuses the home folder or a drive root as the working folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'search-home-'));
  try {
    writeFileSync(join(dir, 'a.txt'), 'secret\n');
    assert.throws(
      () => searchFiles(dir, { pattern: 'secret' }, { home: dir }),
      /home folder or a drive root/
    );
    assert.equal(
      searchFiles(dir, { pattern: 'secret' }, { home: join(dir, 'elsewhere') }).matches.length,
      1
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a byte-capped result, footer included, stays within the output budget', () => {
  const dir = mkdtempSync(join(tmpdir(), 'search-cap-'));
  try {
    writeFileSync(
      join(dir, 'big.txt'),
      Array.from({ length: 2000 }, (_, i) => `hit ${i} ${'x'.repeat(400)}`).join('\n')
    );
    const result = searchFiles(dir, { pattern: 'hit', maxResults: 500 });
    assert.equal(result.truncated, true);
    assert.ok(
      Buffer.byteLength(formatSearch(result)) <= MAX_OUTPUT_BYTES,
      'formatted text fits the cap'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a folder swapped for a junction after listing cannot read outside the root', () => {
  withTree({ 'sub/inside.txt': 'inside\n' }, root => {
    const outside = mkdtempSync(join(tmpdir(), 'agy-search-outside-'));
    try {
      write(outside, 'secret.txt', 'secret\n');
      assert.equal(readInside(root, join(root, 'sub', 'inside.txt')), 'inside\n');
      // The state a concurrent swap leaves: sub was listed as a folder, then replaced by a link.
      rmSync(join(root, 'sub'), { recursive: true });
      symlinkSync(outside, join(root, 'sub'), 'junction');
      assert.equal(readInside(root, join(root, 'sub', 'secret.txt')), undefined);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

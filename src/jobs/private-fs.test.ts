import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, JobStore } from './store.js';
import { tightenHome } from './private-fs.js';
import { meta } from './test-helpers.js';

const posix = { skip: process.platform === 'win32' ? 'POSIX permission bits' : false };
const mode = (path: string) => statSync(path).mode & 0o777;

test(
  'a new store creates its home, folders and job files owner-only even under umask 022',
  posix,
  () => {
    const parent = mkdtempSync(join(tmpdir(), 'agents-jobs-private-'));
    const previous = process.umask(0o022);
    try {
      const home = join(parent, 'home');
      const store = new JobStore(home);
      const job = meta(home, { id: 'private-job', state: 'queued' });
      store.create(job, 'secret prompt');
      atomicWrite(join(store.dir(job.id), 'extra.json'), '{}');
      assert.equal(mode(home), 0o700);
      assert.equal(mode(join(home, 'jobs')), 0o700);
      assert.equal(mode(store.dir(job.id)), 0o700);
      for (const name of [
        'prompt.txt',
        'stdout',
        'final.txt',
        'patch.diff',
        'meta.json',
        'extra.json',
      ])
        assert.equal(mode(join(store.dir(job.id), name)), 0o600, name);
    } finally {
      process.umask(previous);
      rmSync(parent, { recursive: true, force: true });
    }
  }
);

test('startup tightens a home created looser, once, without following symlinks', posix, () => {
  const parent = mkdtempSync(join(tmpdir(), 'agents-jobs-private-'));
  try {
    const home = join(parent, 'home');
    const outside = join(parent, 'outside.txt');
    writeFileSync(outside, 'not ours to change');
    chmodSync(outside, 0o644);
    mkdirSync(join(home, 'jobs', 'old-job'), { recursive: true });
    mkdirSync(join(home, 'cache'));
    writeFileSync(join(home, 'jobs', 'old-job', 'prompt.txt'), 'secret');
    writeFileSync(join(home, 'config.json'), '{}');
    symlinkSync(outside, join(home, 'jobs', 'link'));
    for (const path of [
      home,
      join(home, 'jobs'),
      join(home, 'jobs', 'old-job'),
      join(home, 'cache'),
    ])
      chmodSync(path, 0o755);
    for (const path of [join(home, 'jobs', 'old-job', 'prompt.txt'), join(home, 'config.json')])
      chmodSync(path, 0o664);
    const logged: string[] = [];
    const changed = tightenHome(home, message => logged.push(message));
    assert.equal(changed.length, 6);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /restricted 6 path/);
    assert.equal(mode(home), 0o700);
    assert.equal(mode(join(home, 'jobs', 'old-job')), 0o700);
    assert.equal(mode(join(home, 'jobs', 'old-job', 'prompt.txt')), 0o600);
    assert.equal(mode(outside), 0o644, 'a symlink target is left alone');
    // Once per home and process: a later loosening is not touched again.
    chmodSync(join(home, 'config.json'), 0o644);
    assert.deepEqual(
      tightenHome(home, () => assert.fail('logged twice')),
      []
    );
    assert.equal(mode(join(home, 'config.json')), 0o644);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test(
  'a symlinked allowlisted entry and a symlinked home leave outside targets alone',
  posix,
  () => {
    const parent = mkdtempSync(join(tmpdir(), 'agents-jobs-link-'));
    try {
      const outside = join(parent, 'outside');
      mkdirSync(outside, { mode: 0o755 });
      chmodSync(outside, 0o755);
      writeFileSync(join(outside, 'data'), 'x', { mode: 0o644 });
      chmodSync(join(outside, 'data'), 0o644);
      const real = join(parent, 'real-home');
      mkdirSync(real);
      chmodSync(real, 0o755);
      symlinkSync(outside, join(real, 'cache'));
      writeFileSync(join(real, 'lock.reap'), '1', { mode: 0o644 });
      chmodSync(join(real, 'lock.reap'), 0o644);
      writeFileSync(join(real, 'config.json.0123.tmp'), '{}', { mode: 0o644 });
      chmodSync(join(real, 'config.json.0123.tmp'), 0o644);
      writeFileSync(join(real, '.agents-jobs-0123abcd.sock'), '', { mode: 0o644 });
      chmodSync(join(real, '.agents-jobs-0123abcd.sock'), 0o644);
      writeFileSync(join(real, 'unrelated.txt'), '', { mode: 0o644 });
      chmodSync(join(real, 'unrelated.txt'), 0o644);
      const link = join(parent, 'home-link');
      symlinkSync(real, link);
      tightenHome(link, () => {});
      assert.equal(mode(outside), 0o755);
      assert.equal(mode(join(outside, 'data')), 0o644);
      assert.equal(mode(real), 0o700, 'a symlinked home is tightened through its real path');
      assert.equal(mode(join(real, 'lock.reap')), 0o600);
      assert.equal(mode(join(real, 'config.json.0123.tmp')), 0o600);
      assert.equal(mode(join(real, '.agents-jobs-0123abcd.sock')), 0o600);
      assert.equal(mode(join(real, 'unrelated.txt')), 0o644);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
);

test('only the store own entries are tightened in a shared folder', posix, () => {
  const parent = mkdtempSync(join(tmpdir(), 'agents-jobs-private-'));
  try {
    const home = join(parent, 'shared');
    mkdirSync(join(home, 'jobs'), { recursive: true });
    mkdirSync(join(home, 'photos'));
    writeFileSync(join(home, 'photos', 'a.jpg'), 'x');
    writeFileSync(join(home, 'jobs', 'b.txt'), 'x');
    for (const path of [
      home,
      join(home, 'jobs'),
      join(home, 'photos'),
      join(home, 'photos', 'a.jpg'),
      join(home, 'jobs', 'b.txt'),
    ])
      chmodSync(path, 0o755);
    tightenHome(home, () => {});
    assert.equal(mode(home), 0o700);
    assert.equal(mode(join(home, 'jobs', 'b.txt')), 0o700);
    for (const path of [join(home, 'photos'), join(home, 'photos', 'a.jpg')])
      assert.equal(mode(path), 0o755, path);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('opening a store tightens an existing loose home', posix, () => {
  const parent = mkdtempSync(join(tmpdir(), 'agents-jobs-private-'));
  const error = console.error;
  console.error = () => {};
  try {
    const home = join(parent, 'home');
    mkdirSync(join(home, 'jobs', 'old-job'), { recursive: true });
    writeFileSync(join(home, 'jobs', 'old-job', 'prompt.txt'), 'secret');
    for (const path of [home, join(home, 'jobs'), join(home, 'jobs', 'old-job')])
      chmodSync(path, 0o755);
    chmodSync(join(home, 'jobs', 'old-job', 'prompt.txt'), 0o644);
    new JobStore(home);
    assert.equal(mode(home), 0o700);
    assert.equal(mode(join(home, 'jobs', 'old-job')), 0o700);
    assert.equal(mode(join(home, 'jobs', 'old-job', 'prompt.txt')), 0o600);
  } finally {
    console.error = error;
    rmSync(parent, { recursive: true, force: true });
  }
});

test('a store works under a path with spaces and tightening is a no-op on Windows', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'agents jobs private '));
  try {
    const home = join(parent, 'my home');
    const store = new JobStore(home);
    const job = meta(home, { id: 'spaced-job', state: 'queued' });
    store.create(job, 'hello');
    assert.equal(store.get(job.id).id, job.id);
    assert.equal(store.list().length, 1);
    assert.equal(store.read(job.id, 'prompt'), 'hello');
    assert.equal((await store.page(job.id, 'prompt', 0, 10)).text, 'hello');
    if (process.platform === 'win32') assert.deepEqual(tightenHome(join(parent, 'other')), []);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

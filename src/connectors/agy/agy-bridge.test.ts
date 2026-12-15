import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import { AgyConnector } from './agy.js';
import { JobManager } from '../../jobs/manager.js';
import { fixture, until } from '../../jobs/test-helpers.js';

const installer = resolve('scripts/install-agy-bridge.sh').replace(/\\/g, '/');
const bash =
  process.env.AGENTS_JOBS_BASH ??
  process.env.CLAUDE_CODE_GIT_BASH_PATH ??
  (process.platform === 'win32'
    ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe')
    : 'bash');

function expectedFnmNodePath(execPath: string, fnmDir: string | undefined): string | null {
  if (!fnmDir) return null;
  const versionsDir = resolve(fnmDir, 'node-versions') + sep;
  const underFnm =
    /[\\/]fnm_multishells[\\/]/i.test(execPath) ||
    resolve(execPath).toLowerCase().startsWith(versionsDir.toLowerCase());
  if (!underFnm) return null;
  for (const candidate of [
    join(fnmDir, 'aliases', 'default', 'node.exe'),
    join(fnmDir, 'aliases', 'default', 'bin', 'node'),
  ]) {
    try {
      if (statSync(candidate).isFile()) return resolve(candidate);
    } catch {
      /* try next */
    }
  }
  try {
    return realpathSync(execPath);
  } catch {
    return null;
  }
}

function expectedNodePath(execPath = process.execPath, env = process.env): string {
  const fnmPath = expectedFnmNodePath(execPath, env.FNM_DIR);
  if (fnmPath) return fnmPath;
  const exe = basename(execPath);
  const versionDir = dirname(execPath);
  const nvmDir = dirname(versionDir);
  if (
    /^node\.exe$/i.test(exe) &&
    /^v\d+\.\d+\.\d+/i.test(basename(versionDir)) &&
    /^nvm$/i.test(basename(nvmDir))
  ) {
    const candidates: string[] = [];
    if (env.NVM_SYMLINK) candidates.push(join(env.NVM_SYMLINK, 'node.exe'));
    candidates.push(join(dirname(nvmDir), '.nodejs', 'node.exe'));
    for (const candidate of candidates) {
      try {
        if (statSync(candidate).isFile()) return resolve(candidate);
      } catch {
        /* try next */
      }
    }
  }
  return execPath;
}

function envWithPrependedPath(
  dir: string,
  extra: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  let currentPath = '';
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.toLowerCase() === 'path') currentPath = value;
    else if (key.toLowerCase() !== 'nvm_symlink') env[key] = value;
  }
  env.PATH = currentPath ? `${dir}${process.platform === 'win32' ? ';' : ':'}${currentPath}` : dir;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

test('global bridge installer is idempotent, backs up originals and preserves other servers on uninstall', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy installer '));
  const config = join(dir, 'mcp_config.json');
  const original = JSON.stringify({
    custom: true,
    mcpServers: {
      other: { command: 'user-command', env: { USER_VALUE: 'preserved' } },
    },
  });
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      env: { ...process.env, AGY_MCP_CONFIG_PATH: config },
      encoding: 'utf8',
      windowsHide: true,
    });
  try {
    writeFileSync(config, original);
    let result = run();
    assert.equal(result.status, 0, result.stderr);
    const installed = JSON.parse(readFileSync(config, 'utf8'));
    assert.deepEqual(installed.mcpServers.other, JSON.parse(original).mcpServers.other);
    assert.equal(installed.custom, true);
    assert.equal(installed.mcpServers.agent_bridge.command, expectedNodePath());
    assert.equal(
      installed.mcpServers.agent_bridge.args[0],
      fileURLToPath(new URL('../../bridge/agent-bridge.js', import.meta.url))
    );
    assert.equal(installed.mcpServers.agent_bridge.env, undefined);
    assert.ok(installed.mcpServers.agent_bridge.timeoutSeconds >= 86400);
    const backups = () => readdirSync(dir).filter(name => name.includes('.backup-'));
    assert.equal(backups().length, 1);
    assert.equal(readFileSync(join(dir, backups()[0]), 'utf8'), original);
    const before = readFileSync(config, 'utf8');
    result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(config, 'utf8'), before);
    assert.equal(backups().length, 1);
    result = run('--uninstall');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), JSON.parse(original));
    assert.equal(run('--uninstall').status, 0);
    writeFileSync(config, 'invalid JSON');
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(config, 'utf8'), 'invalid JSON');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global bridge installer leaves unrelated servers alone, even under pre-rename-looking paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy installer legacy '));
  const config = join(dir, 'mcp_config.json');
  const oldRepo = ['agent', 'jobs'].join('-');
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      env: { ...process.env, AGY_MCP_CONFIG_PATH: config },
      encoding: 'utf8',
      windowsHide: true,
    });
  const servers = {
    other: { command: 'user-command' },
    old_repo: {
      command: 'node',
      args: [`C:\\Users\\test\\Git\\${oldRepo}\\dist\\bridge\\agent-bridge.js`],
    },
    old_home: { command: `C:/Users/test/.${oldRepo}/bridge/agent-bridge.js`, args: [] },
  };
  const seed = () => writeFileSync(config, JSON.stringify({ mcpServers: servers }));
  try {
    seed();
    assert.equal(run().status, 0);
    const { agent_bridge: bridge, ...rest } = JSON.parse(readFileSync(config, 'utf8')).mcpServers;
    assert.deepEqual(rest, servers);
    assert.equal(
      bridge.args[0],
      fileURLToPath(new URL('../../bridge/agent-bridge.js', import.meta.url))
    );
    seed();
    assert.equal(run('--uninstall').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).mcpServers, servers);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global bridge installer never overwrites or removes an agent_bridge entry it does not own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy installer foreign '));
  const config = join(dir, 'mcp_config.json');
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      env: { ...process.env, AGY_MCP_CONFIG_PATH: config },
      encoding: 'utf8',
      windowsHide: true,
    });
  const foreignBridge = join(dir, 'else', 'bridge.js');
  mkdirSync(join(dir, 'else'));
  writeFileSync(foreignBridge, '');
  const seeded = JSON.stringify({
    mcpServers: {
      agent_bridge: { command: 'node', args: [foreignBridge] },
      other: { command: 'user-command' },
    },
  });
  try {
    writeFileSync(config, seeded);
    let result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /agent_bridge MCP entry that does not run this checkout/);
    assert.match(result.stderr, /else[\\/]bridge\.js/);
    assert.equal(readFileSync(config, 'utf8'), seeded);
    assert.equal(
      readdirSync(dir).some(name => name.includes('.backup-')),
      false
    );
    result = run('--uninstall');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Kept an agent_bridge entry/);
    assert.match(result.stdout, /Nothing removed/);
    assert.equal(readFileSync(config, 'utf8'), seeded);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global bridge installer replaces an agent_bridge entry whose target file no longer exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy installer stale '));
  const config = join(dir, 'mcp_config.json');
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      env: { ...process.env, AGY_MCP_CONFIG_PATH: config },
      encoding: 'utf8',
      windowsHide: true,
    });
  const stale = join(dir, 'moved-checkout', 'dist', 'bridge', 'agent-bridge.js');
  try {
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          agent_bridge: { command: 'node', args: [stale] },
          other: { command: 'user-command' },
        },
      })
    );
    // Uninstall leaves a stale entry alone: it is not provably ours.
    let result = run('--uninstall');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).mcpServers.agent_bridge.args[0], stale);
    result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Replacing a stale agent_bridge entry/);
    const servers = JSON.parse(readFileSync(config, 'utf8')).mcpServers;
    assert.equal(
      servers.agent_bridge.args[0],
      fileURLToPath(new URL('../../bridge/agent-bridge.js', import.meta.url))
    );
    assert.deepEqual(servers.other, { command: 'user-command' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global bridge installer never treats an npx or other-file launcher as stale', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy installer launchers '));
  const config = join(dir, 'mcp_config.json');
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      env: { ...process.env, AGY_MCP_CONFIG_PATH: config },
      encoding: 'utf8',
      windowsHide: true,
    });
  try {
    for (const entry of [
      { command: 'npx', args: ['-y', 'some-bridge'] },
      { command: 'node', args: [join(dir, 'gone', 'other-server.js')] },
    ]) {
      const seeded = JSON.stringify({ mcpServers: { agent_bridge: entry } });
      writeFileSync(config, seeded);
      const result = run();
      assert.notEqual(result.status, 0, 'a foreign launcher is refused, not replaced');
      assert.equal(readFileSync(config, 'utf8'), seeded);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared runner passes worker identity through agy spawn env to an inheriting fake MCP child', async () => {
  const f = fixture();
  const connector = new AgyConnector({
    mcpConfigPath: join(f.home, 'absent-config.json'),
  });
  connector.detect = async () => ({ available: true });
  const build = connector.build.bind(connector);
  connector.build = job => ({
    ...build(job),
    exe: process.execPath,
    args: [f.script],
  });
  writeFileSync(
    f.script,
    `
    const { spawnSync } = require("node:child_process");
    const script = 'console.log(JSON.stringify({ id: process.env.AGENT_JOB_ID, home: process.env.AGENTS_JOBS_HOME }))';
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', windowsHide: true });
    process.stdin.resume();
    process.stdin.on('end', () => console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: child.stdout.trim() } })));
    // End the worker's turn; agy's stdin plan will close its input.
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: child.stdout.trim() } }));
  `
  );
  const manager = new JobManager(connector, f.config);
  try {
    const { jobId } = await manager.start({
      prompt: 'fake env test',
      cwd: f.home,
      mode: 'write',
    });
    await until(() => manager.store.get(jobId).state === 'completed');
    const result = await manager.result(jobId);
    assert.deepEqual(JSON.parse(result.final!), { id: jobId, home: f.home });
    assert.equal(existsSync(join(f.home, '.agents')), false);
  } finally {
    await manager.dispose();
    f.cleanup();
  }
});

test('bridge without worker env advertises no tools and exits quietly on EOF', async () => {
  const env = { ...process.env };
  delete env.AGENT_JOB_ID;
  delete env.AGENTS_JOBS_HOME;
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../../bridge/agent-bridge.js', import.meta.url))],
    {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  let out = '',
    err = '';
  child.stdout!.on('data', chunk => (out += chunk));
  child.stderr!.on('data', chunk => (err += chunk));
  try {
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    await until(() => out.includes('\n'), 'empty tools reply', 5000);
    assert.deepEqual(JSON.parse(out.trim()).result.tools, []);
    child.stdin!.end();
    await until(() => child.exitCode !== null, 'inactive bridge exit', 5000);
    assert.equal(child.exitCode, 0);
    assert.equal(err, '');
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test('global bridge installer prints run npm run build first when dist is not built', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy installer unbuilt '));
  const config = join(dir, 'mcp_config.json');
  const fakeScript = join(dir, 'install-agy-bridge.sh');
  const scriptContent = readFileSync(installer, 'utf8');
  writeFileSync(fakeScript, scriptContent);
  try {
    const result = spawn.sync(bash, [fakeScript.replace(/\\/g, '/')], {
      env: { ...process.env, AGY_MCP_CONFIG_PATH: config },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /run npm run build first/);
    assert.doesNotMatch(result.stderr, /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global bridge installer --with-orchestrator registers agents and --uninstall removes only owned entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy installer orch '));
  const config = join(dir, 'mcp_config.json');
  const original = JSON.stringify({
    custom: true,
    mcpServers: {
      other: { command: 'user-command', env: { USER_VALUE: 'preserved' } },
    },
  });
  const run = (...args: string[]) =>
    spawn.sync(bash, [installer, ...args], {
      env: { ...process.env, AGY_MCP_CONFIG_PATH: config },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
  try {
    writeFileSync(config, original);
    let result = run('--with-orchestrator');
    assert.equal(result.status, 0, result.stderr);
    const installed = JSON.parse(readFileSync(config, 'utf8'));
    assert.deepEqual(installed.mcpServers.other, JSON.parse(original).mcpServers.other);
    assert.equal(installed.custom, true);
    assert.equal(installed.mcpServers.agent_bridge.command, expectedNodePath());
    assert.equal(installed.mcpServers.agents.command, expectedNodePath());
    assert.equal(
      installed.mcpServers.agent_bridge.args[0],
      fileURLToPath(new URL('../../bridge/agent-bridge.js', import.meta.url))
    );
    assert.equal(
      installed.mcpServers.agents.args[0],
      fileURLToPath(new URL('../../index.js', import.meta.url))
    );
    assert.equal(installed.mcpServers.agents.env, undefined);
    assert.equal(
      installed.mcpServers.agents.timeoutSeconds,
      installed.mcpServers.agent_bridge.timeoutSeconds
    );
    const backups = () => readdirSync(dir).filter(name => name.includes('.backup-'));
    assert.equal(backups().length, 1);
    assert.equal(readFileSync(join(dir, backups()[0]), 'utf8'), original);

    const before = readFileSync(config, 'utf8');
    result = run('--with-orchestrator');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(config, 'utf8'), before);
    assert.equal(backups().length, 1);

    result = run('--uninstall');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), JSON.parse(original));
    assert.equal(run('--uninstall').status, 0);
    assert.equal(run('--uninstall', '--with-orchestrator').status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

if (process.platform === 'win32') {
  test('global bridge installer writes the stable nvm-windows Node path and leaves non-nvm paths unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-nvm-bridge-'));
    const config = join(dir, 'mcp_config.json');
    const nvmVersionDir = join(dir, 'nvm', 'v99.0.0');
    const plainNodeDir = join(dir, 'plain-node');
    const symlinkDir = join(dir, 'nvm-symlink');
    const dotNodejsDir = join(dir, '.nodejs');
    const junctions: string[] = [];
    const runWith = (
      nodeDir: string,
      extra: Record<string, string | undefined>,
      ...args: string[]
    ) =>
      spawn.sync(bash, [installer, ...args], {
        env: envWithPrependedPath(nodeDir, { AGY_MCP_CONFIG_PATH: config, ...extra }),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      });
    try {
      mkdirSync(join(dir, 'nvm'), { recursive: true });
      mkdirSync(symlinkDir, { recursive: true });
      mkdirSync(dotNodejsDir, { recursive: true });
      symlinkSync(dirname(process.execPath), nvmVersionDir, 'junction');
      junctions.push(nvmVersionDir);
      symlinkSync(dirname(process.execPath), plainNodeDir, 'junction');
      junctions.push(plainNodeDir);
      writeFileSync(join(symlinkDir, 'node.exe'), '');
      writeFileSync(join(dotNodejsDir, 'node.exe'), '');

      // 1. NVM_SYMLINK/node.exe takes priority over sibling .nodejs/node.exe.
      let result = runWith(nvmVersionDir, { NVM_SYMLINK: symlinkDir }, '--with-orchestrator');
      assert.equal(result.status, 0, result.stderr);
      let installed = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(installed.mcpServers.agent_bridge.command, join(symlinkDir, 'node.exe'));
      assert.equal(installed.mcpServers.agents.command, join(symlinkDir, 'node.exe'));

      // 2. Without NVM_SYMLINK, falls back to sibling .nodejs/node.exe.
      result = runWith(nvmVersionDir, { NVM_SYMLINK: undefined }, '--with-orchestrator');
      assert.equal(result.status, 0, result.stderr);
      installed = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(installed.mcpServers.agent_bridge.command, join(dotNodejsDir, 'node.exe'));
      assert.equal(installed.mcpServers.agents.command, join(dotNodejsDir, 'node.exe'));

      // 3. Without either link, keeps the versioned execPath.
      unlinkSync(join(dotNodejsDir, 'node.exe'));
      result = runWith(nvmVersionDir, { NVM_SYMLINK: undefined });
      assert.equal(result.status, 0, result.stderr);
      installed = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(installed.mcpServers.agent_bridge.command, join(nvmVersionDir, 'node.exe'));

      // 4. Outside nvm/vX.Y.Z, keeps execPath unchanged even if NVM_SYMLINK is set.
      result = runWith(plainNodeDir, { NVM_SYMLINK: symlinkDir });
      assert.equal(result.status, 0, result.stderr);
      installed = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(installed.mcpServers.agent_bridge.command, join(plainNodeDir, 'node.exe'));

      // 5. Under fnm, prefers FNM_DIR/aliases/default/node.exe, else the real version path.
      const fnmDir = join(dir, 'fnm');
      const fnmVersionDir = join(fnmDir, 'node-versions', 'v99.0.0', 'installation');
      mkdirSync(dirname(fnmVersionDir), { recursive: true });
      mkdirSync(join(fnmDir, 'aliases', 'default'), { recursive: true });
      symlinkSync(dirname(process.execPath), fnmVersionDir, 'junction');
      junctions.push(fnmVersionDir);
      writeFileSync(join(fnmDir, 'aliases', 'default', 'node.exe'), '');
      result = runWith(
        fnmVersionDir,
        { NVM_SYMLINK: undefined, FNM_DIR: fnmDir },
        '--with-orchestrator'
      );
      assert.equal(result.status, 0, result.stderr);
      installed = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(
        installed.mcpServers.agent_bridge.command,
        join(fnmDir, 'aliases', 'default', 'node.exe')
      );
      assert.equal(
        installed.mcpServers.agents.command,
        join(fnmDir, 'aliases', 'default', 'node.exe')
      );
      // FNM_DIR unset: fnm's default location under APPDATA is found.
      result = runWith(fnmVersionDir, { NVM_SYMLINK: undefined, FNM_DIR: undefined, APPDATA: dir });
      assert.equal(result.status, 0, result.stderr);
      installed = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(
        installed.mcpServers.agent_bridge.command,
        join(fnmDir, 'aliases', 'default', 'node.exe')
      );
      unlinkSync(join(fnmDir, 'aliases', 'default', 'node.exe'));
      result = runWith(fnmVersionDir, { NVM_SYMLINK: undefined, FNM_DIR: fnmDir });
      assert.equal(result.status, 0, result.stderr);
      installed = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(
        installed.mcpServers.agent_bridge.command,
        realpathSync(join(fnmVersionDir, 'node.exe'))
      );
    } finally {
      for (const junction of junctions) {
        try {
          rmdirSync(junction);
        } catch {
          /* ignore */
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

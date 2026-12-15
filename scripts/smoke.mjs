import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { processTreeAlive } from '../dist/jobs/proc.js';

const execFileAsync = promisify(execFile);
const ALL_CONNECTORS = ['codex', 'agy', 'claude'];
const notReady = () => Object.fromEntries(ALL_CONNECTORS.map(id => [id, false]));
const EFFORT_SUFFIXES = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const DEFAULT_TIMEOUT_SEC = 180;
const REQUIRED_TOOLS = [
  'health',
  'codex_agent',
  'codex_usage',
  'agy_agent',
  'agy_usage',
  'claude_agent',
  'claude_usage',
  'agent_status',
  'agent_result',
  'agent_answer',
  'agent_stop',
  'agent_message',
  'agent_list',
];

function parseArgs(argv) {
  let only;
  let keep = false;
  const required = new Set();
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let full = false;

  const takeValue = (flag, index) => {
    const arg = argv[index];
    const eq = arg.indexOf('=');
    if (eq !== -1) return { value: arg.slice(eq + 1), nextIndex: index };
    if (index + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return { value: argv[index + 1], nextIndex: index + 1 };
  };

  const parseConnectors = (flag, raw) => {
    const items = raw.split(',').map(s => s.trim()).filter(Boolean);
    if (!items.length) throw new Error(`${flag} requires at least one connector (${ALL_CONNECTORS.join(', ')})`);
    for (const item of items) {
      if (!ALL_CONNECTORS.includes(item)) {
        throw new Error(`Unknown connector in ${flag}: ${item} (expected ${ALL_CONNECTORS.join(', ')})`);
      }
    }
    return [...new Set(items)];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/smoke.mjs [--only codex|agy|claude] [--require codex,agy,claude] [--timeout <s>] [--full] [--keep]\n' +
          '  --only X      run only the listed connectors (default: all, or the --require list when --only is absent)\n' +
          '  --require X   fail if a listed connector is unavailable; alone it also limits the run to those connectors\n' +
          '  --keep        keep the temp AGENTS_JOBS_HOME after a passing run'
      );
      process.exit(0);
    }
    if (arg === '--full') {
      full = true;
      continue;
    }
    if (arg === '--keep') {
      keep = true;
      continue;
    }
    if (arg === '--only' || arg.startsWith('--only=')) {
      const { value, nextIndex } = takeValue('--only', i);
      only = parseConnectors('--only', value);
      i = nextIndex;
      continue;
    }
    if (arg === '--require' || arg.startsWith('--require=')) {
      const { value, nextIndex } = takeValue('--require', i);
      for (const item of parseConnectors('--require', value)) required.add(item);
      i = nextIndex;
      continue;
    }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const { value, nextIndex } = takeValue('--timeout', i);
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`--timeout must be a positive number of seconds, got: ${value}`);
      }
      timeoutSec = parsed;
      i = nextIndex;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  // Without --only, --require alone also limits the run; with neither, every connector runs.
  if (only) {
    const outside = [...required].filter(id => !only.includes(id));
    if (outside.length) {
      throw new Error(`--require ${outside.join(',')} is not in --only ${only.join(',')}; add it to --only or drop --only`);
    }
  }
  const selected = only ?? (required.size ? [...required] : [...ALL_CONNECTORS]);
  return { only: new Set(selected), required, timeoutSec, full, keep };
}

const singleLine = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const settleWithin = async (promise, ms) => {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => {
      timer = setTimeout(() => resolve({ timeout: true }), ms);
    })]);
  } finally { clearTimeout(timer); }
};
const recordPath = (home, jobId) => join(home, 'jobs', jobId, 'meta.json');

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function listJobIds(home) {
  const jobsDir = join(home, 'jobs');
  if (!existsSync(jobsDir)) return [];
  return readdirSync(jobsDir).filter(name => /^[a-zA-Z0-9-]+$/.test(name));
}

function getLightModel(registry, connector) {
  if (connector === 'claude') return 'haiku';
  const entry = registry?.categories?.light?.[connector];
  if (typeof entry === 'string' && entry.trim()) return entry.trim();
  if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0].trim()) return entry[0].trim();
  return undefined;
}

function getRegistryModels(registry, connector) {
  const found = [];
  const seen = new Set();
  const collect = source => {
    if (!source || typeof source !== 'object') return;
    for (const [category, entry] of Object.entries(source)) {
      if (!entry || typeof entry !== 'object') continue;
      const raw = entry[connector];
      const effort = typeof entry.effort === 'string' ? entry.effort.trim() : undefined;
      const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
      for (const value of values) {
        if (typeof value !== 'string' || !value.trim()) continue;
        const model = value.trim();
        const key = `${model}\0${effort ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ category, model, effort });
      }
    }
  };
  collect(registry?.categories);
  collect(registry?.substitutes);
  return found;
}

function matchRegistryModel(entry, cliSet) {
  if (cliSet.has(entry.model)) return `${entry.model}=exact`;
  if (entry.effort) {
    const suffixed = `${entry.model}-${entry.effort}`;
    if (cliSet.has(suffixed)) return `${entry.model}+${entry.effort}->${suffixed}`;
    return undefined;
  }
  const variant = EFFORT_SUFFIXES.map(e => `${entry.model}-${e}`).find(v => cliSet.has(v));
  return variant ? `${entry.model}->${variant}` : undefined;
}

async function callToolJson(client, name, args, timeoutMs, onProgress) {
  const result = await client.callTool(
    { name, arguments: args },
    undefined,
    { timeout: timeoutMs, ...(onProgress ? { onprogress: onProgress } : {}) }
  );
  const text = Array.isArray(result?.content)
    ? result.content.find(item => item?.type === 'text' && typeof item.text === 'string')?.text ?? ''
    : '';
  if (result?.isError) {
    throw new Error(singleLine(text || `${name} returned isError=true`));
  }
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      if (result?.structuredContent) return result.structuredContent;
      throw new Error(`${name} returned non-JSON text: ${singleLine(text.slice(0, 200))}`);
    }
  }
  if (result?.structuredContent) return result.structuredContent;
  throw new Error(`${name} returned empty content`);
}

function extractJobIdFromProgress(progress) {
  const message = typeof progress?.message === 'string' ? progress.message : '';
  return /^(?:codex|agy|claude)\s+([a-zA-Z0-9-]+)\s+/.exec(message)?.[1];
}

function resolveNewJobId(home, beforeIds, trackedId) {
  return trackedId ?? listJobIds(home).find(id => !beforeIds.has(id));
}

async function safeStopJob(client, jobId) {
  if (!jobId) return;
  try {
    await callToolJson(client, 'agent_stop', { jobId }, 15000);
  } catch {
    /* Best-effort cleanup so a failed check never leaves a worker running. */
  }
}

export function remainingProcessesScript(jobId, rootPid, smokePid = process.pid) {
  const psQuote = value => `'${String(value).replace(/'/g, "''")}'`;
  return [
    '$ErrorActionPreference = "Stop"',
    `$jobId = ${psQuote(jobId)}`,
    `$rootPid = ${Number.isInteger(rootPid) ? rootPid : -1}`,
    '$selfPid = $PID',
    `$smokePid = ${smokePid}`,
    '@(Get-CimInstance Win32_Process | Where-Object {',
    '  $_.ProcessId -ne $selfPid -and $_.ProcessId -ne $smokePid -and (',
    '    ($rootPid -gt 0 -and $_.ParentProcessId -eq $rootPid) -or',
    '    ($_.CommandLine -and $_.CommandLine.Contains($jobId))',
    '  )',
    '} | Select-Object ProcessId,Name,ParentProcessId) | ConvertTo-Json -Compress',
  ].join('\n');
}

export async function findRemainingProcesses(jobId, rootPid, runPs) {
  if (process.platform !== 'win32' && !runPs) return [];
  const ps = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const script = remainingProcessesScript(jobId, rootPid);
  const { stdout } = runPs
    ? await runPs(script)
    : await execFileAsync(
        ps,
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 10000 }
      );
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === 'null') return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export async function waitForTreeDead(home, jobId, preStopMeta, deps) {
  const {
    now = Date.now,
    sleep: pause = sleep,
    timeoutMs = 5000,
    treeAlive = processTreeAlive,
    findRemaining = findRemainingProcesses,
  } = deps ?? {};
  const deadline = now() + timeoutMs;
  const probe = async () => {
    const postMeta = readJsonSafe(recordPath(home, jobId)) ?? preStopMeta;
    const alive = await treeAlive(postMeta?.process, postMeta?.descendants ?? []);
    const reserved = postMeta?.reserved === true;
    try {
      const remaining = await findRemaining(jobId, postMeta?.process?.pid);
      return {
        dead: !alive && !reserved && remaining.length === 0,
        alive,
        reserved,
        remaining,
      };
    } catch (error) {
      return {
        dead: false,
        alive,
        reserved,
        remaining: [],
        probeError: error instanceof Error ? error.message : String(error),
      };
    }
  };
  while (now() < deadline) {
    const result = await probe();
    if (result.dead) return result;
    await pause(200);
  }
  return probe();
}

function startBackgroundLaunch(client, toolName, args, timeoutMs, onJobId) {
  let settled = false;
  const promise = callToolJson(client, toolName, args, timeoutMs, p => onJobId(extractJobIdFromProgress(p)))
    .then(value => {
      settled = true;
      return { ok: true, value };
    })
    .catch(error => {
      settled = true;
      return { ok: false, error };
    });
  return { promise, isSettled: () => settled };
}

async function checkHealth(client, options, stepTimeoutMs, getStderr, report) {
  const ready = notReady();
  const reason = Object.fromEntries(ALL_CONNECTORS.map(id => [id, 'not checked']));
  try {
    const { tools } = await client.listTools(undefined, { timeout: stepTimeoutMs });
    const names = new Set(tools.map(tool => tool.name));
    for (const expected of REQUIRED_TOOLS) {
      if (!names.has(expected)) throw new Error(`Missing MCP tool: ${expected}`);
    }
    const health = await callToolJson(client, 'health', {}, stepTimeoutMs);
    const parts = [];
    const missingRequired = [];
    for (const id of ALL_CONNECTORS) {
      const entry = health?.connectors?.[id];
      const available = Boolean(
        entry?.available && entry?.installed && entry?.authenticated && entry?.jobsEnabled !== false
      );
      ready[id] = available;
      reason[id] = available
        ? `${entry.version ?? 'ready'}`
        : (entry?.reason ?? 'CLI unavailable or signed out');
      if (!available && options.required.has(id)) {
        missingRequired.push(`${id} (${reason[id]})`);
      }
      if (options.only.has(id) || options.required.has(id)) {
        parts.push(available ? `${id}=${entry.version ?? 'ok'}` : `${id}=unavailable (${reason[id]})`);
      }
    }
    if (missingRequired.length) {
      report('health', 'FAIL', `required CLI unavailable: ${missingRequired.join('; ')}`);
    } else {
      const serverVer = client.getServerVersion()?.version ?? 'unknown';
      report('health', 'PASS', `server ${serverVer} (${tools.length} tools); ${parts.join(', ')}`);
    }
    return { health, ready, reason };
  } catch (error) {
    const stderr = getStderr().trim();
    const detail = stderr ? `${error.message} | stderr: ${singleLine(stderr)}` : error.message;
    report('health', 'FAIL', detail);
    return { health: undefined, ready, reason };
  }
}

async function checkUsage(client, id, stepTimeoutMs, report) {
  try {
    const usage = await callToolJson(client, `${id}_usage`, {}, stepTimeoutMs);
    if (!usage?.available) throw new Error(usage?.reason || 'usage.available is false');
    if (id === 'codex' || id === 'claude') {
      const windows = [usage.fiveHour && '5h', usage.weekly && 'weekly'].filter(Boolean);
      if (!windows.length) throw new Error(`${id}_usage returned no fiveHour or weekly window`);
      report(`${id}/usage`, 'PASS', `source=${usage.source ?? 'unknown'}, windows=${windows.join('+')}`);
      return;
    }
    const groups = Array.isArray(usage.groups) ? usage.groups : [];
    const windows = groups.flatMap(g =>
      [g.fiveHour && `${g.short}:5h`, g.weekly && `${g.short}:weekly`].filter(Boolean)
    );
    if (!windows.length) throw new Error('agy_usage returned no quota windows');
    report(
      `${id}/usage`,
      'PASS',
      `source=${usage.source ?? 'unknown'}, windows=${windows.length} (${windows.slice(0, 4).join(', ')})`
    );
  } catch (error) {
    report(`${id}/usage`, 'FAIL', error.message);
  }
}

function checkModels(health, registry, hasRegistry, id, report) {
  try {
    const expected = getRegistryModels(registry, id);
    if (!expected.length) {
      report(
        `${id}/models`,
        'SKIP',
        hasRegistry ? `models.json names no models for ${id}` : 'models.json not present in real home'
      );
      return;
    }
    const serverModels = health?.connectors?.[id]?.models;
    const cliModels = Array.isArray(serverModels) ? serverModels : [];
    if (!cliModels.length) throw new Error(`health.connectors.${id}.models is empty`);
    const cliSet = new Set(cliModels);
    const matched = [];
    const missing = [];
    for (const entry of expected) {
      const form = matchRegistryModel(entry, cliSet);
      if (form) matched.push(form);
      else missing.push(`${entry.model}${entry.effort ? `+${entry.effort}` : ''} (${entry.category})`);
    }
    if (missing.length) {
      throw new Error(`missing from CLI list [${cliModels.join(', ')}]: ${missing.join(', ')}`);
    }
    report(
      `${id}/models`,
      'PASS',
      `matched ${matched.length}/${expected.length} (${matched.join(', ')}; ${cliModels.length} CLI models)`
    );
  } catch (error) {
    report(`${id}/models`, 'FAIL', error.message);
  }
}

async function checkPlain(client, ctx, id, lightModel, report) {
  const beforeIds = new Set(listJobIds(ctx.tempHome));
  let trackedId;
  try {
    const args = {
      prompt: 'Reply with the single word ok.',
      cwd: ctx.workDir,
      mode: 'read',
      ...(lightModel ? { model: lightModel } : {}),
      effort: 'low',
    };
    const res = await callToolJson(client, `${id}_agent`, args, ctx.stepTimeoutMs, p => {
      trackedId ??= extractJobIdFromProgress(p);
    });
    trackedId ??= res.jobId;
    if (!res.jobId) throw new Error('launch response missing jobId');
    if (
      !res.capabilities ||
      typeof res.capabilities !== 'object' ||
      !('steering' in res.capabilities) ||
      !('approvals' in res.capabilities) ||
      !('resume' in res.capabilities)
    ) {
      throw new Error(`launch response missing capabilities: ${JSON.stringify(res.capabilities)}`);
    }
    if (typeof res.seq !== 'number' || res.seq < 1) {
      throw new Error(`launch response missing valid seq (got ${JSON.stringify(res.seq)})`);
    }
    if (res.event !== 'stopped') {
      throw new Error(`expected event=stopped, got ${res.event} (state=${res.state})`);
    }
    if (res.state !== 'completed') {
      throw new Error(`expected state=completed, got ${res.state} (${res.error ?? res.reason ?? 'no error'})`);
    }
    if (typeof res.final !== 'string' || !/\bok\b/i.test(res.final)) {
      throw new Error(`final text does not contain ok: ${JSON.stringify(res.final)}`);
    }
    const fetched = await callToolJson(client, 'agent_result', { jobId: res.jobId }, ctx.stepTimeoutMs);
    if (typeof fetched.seq !== 'number' || fetched.seq !== res.seq) {
      throw new Error(`agent_result seq mismatch: ${fetched.seq} vs ${res.seq}`);
    }
    if (!fetched.capabilities || typeof fetched.capabilities !== 'object') {
      throw new Error('agent_result missing capabilities');
    }
    if (typeof fetched.final !== 'string' || !/\bok\b/i.test(fetched.final)) {
      throw new Error(`agent_result final missing ok: ${JSON.stringify(fetched.final)}`);
    }
    report(
      `${id}/plain`,
      'PASS',
      `job ${res.jobId} model=${res.model ?? 'default'} seq=${res.seq} capabilities=${res.capabilities.steering}/${res.capabilities.approvals} final=${JSON.stringify(singleLine(res.final).slice(0, 40))}`
    );
  } catch (error) {
    const jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
    await safeStopJob(client, jobId);
    report(`${id}/plain`, 'FAIL', error.message, jobId);
  }
}

async function checkQuestion(client, ctx, id, lightModel, report) {
  const beforeIds = new Set(listJobIds(ctx.tempHome));
  let trackedId;
  const deadline = Date.now() + ctx.stepTimeoutMs;
  try {
    const args = {
      prompt:
        "Call the ask_orchestrator tool with the question 'Which colour?'. Then reply with exactly the answer you receive.",
      cwd: ctx.workDir,
      mode: 'read',
      ...(lightModel ? { model: lightModel } : {}),
      effort: 'low',
    };
    const qRes = await callToolJson(client, `${id}_agent`, args, ctx.stepTimeoutMs, p => {
      trackedId ??= extractJobIdFromProgress(p);
    });
    trackedId ??= qRes.jobId;
    if (!qRes.jobId) throw new Error('launch response missing jobId');
    if (qRes.event !== 'question') {
      throw new Error(
        `expected event=question, got event=${qRes.event} state=${qRes.state} final=${JSON.stringify(singleLine(qRes.final).slice(0, 80))}`
      );
    }
    const qid = qRes.awaitingInput?.qid;
    const aRes = await callToolJson(
      client,
      'agent_answer',
      { jobId: qRes.jobId, answer: 'blue', ...(qid ? { qid } : {}) },
      Math.max(5000, deadline - Date.now())
    );
    if (!aRes.responded) throw new Error(`agent_answer responded=false: ${JSON.stringify(aRes)}`);
    if (aRes.event !== 'stopped') {
      throw new Error(`expected event=stopped after answer, got ${aRes.event} (state=${aRes.state})`);
    }
    if (aRes.state !== 'completed') {
      throw new Error(`expected state=completed after answer, got ${aRes.state} (${aRes.error ?? aRes.reason ?? 'no error'})`);
    }
    if (typeof aRes.final !== 'string' || !/blue/i.test(aRes.final)) {
      throw new Error(`final text does not contain blue: ${JSON.stringify(aRes.final)}`);
    }
    report(
      `${id}/question`,
      'PASS',
      `job ${qRes.jobId} question->blue->completed seq=${aRes.seq} final=${JSON.stringify(singleLine(aRes.final).slice(0, 40))}`
    );
  } catch (error) {
    const jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
    await safeStopJob(client, jobId);
    report(`${id}/question`, 'FAIL', error.message, jobId);
  }
}

async function checkStop(client, ctx, id, lightModel, report) {
  const beforeIds = new Set(listJobIds(ctx.tempHome));
  let trackedId;
  const deadline = Date.now() + ctx.stepTimeoutMs;
  const remainingMs = () => Math.max(1000, deadline - Date.now());
  const launch = startBackgroundLaunch(
    client,
    `${id}_agent`,
    {
      prompt: 'Count slowly from 1 to 500, one number per line.',
      cwd: ctx.workDir,
      mode: 'read',
      ...(lightModel ? { model: lightModel } : {}),
      effort: 'low',
    },
    ctx.stepTimeoutMs,
    jid => {
      trackedId ??= jid;
    }
  );
  try {
    let jobId;
    let startedMeta;
    while (Date.now() < deadline) {
      jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
      if (jobId) {
        const meta = readJsonSafe(recordPath(ctx.tempHome, jobId));
        if (meta?.state === 'running' && meta.process?.pid) {
          startedMeta = meta;
          break;
        }
        if (meta && !['queued', 'running'].includes(meta.state)) {
          throw new Error(`job ${jobId} ended (${meta.state}) before agent_stop could run`);
        }
      }
      if (launch.isSettled()) {
        const settled = await launch.promise;
        throw new Error(
          settled.ok
            ? `job settled (${settled.value?.state}) before agent_stop could run`
            : `launch failed before running: ${settled.error.message}`
        );
      }
      await sleep(200);
    }
    if (!jobId || !startedMeta) throw new Error('timed out waiting for job to start with PID');

    const stopRes = await callToolJson(client, 'agent_stop', { jobId }, Math.min(30000, remainingMs()));
    if (stopRes.state !== 'killed') {
      throw new Error(`agent_stop returned state=${stopRes.state}, expected killed`);
    }
    const outcome = await settleWithin(launch.promise, Math.min(15000, remainingMs()));
    if (outcome?.timeout) throw new Error('blocked launch call did not settle after agent_stop');
    if (outcome.ok && outcome.value?.state !== 'killed') {
      throw new Error(`launch settled with state=${outcome.value?.state}, expected killed`);
    }
    const cleanup = await waitForTreeDead(ctx.tempHome, jobId, startedMeta);
    if (!cleanup.dead) {
      throw new Error(
        `lingering process after agent_stop (alive=${cleanup.alive}, reserved=${cleanup.reserved}, remaining=${JSON.stringify(cleanup.remaining)}${cleanup.probeError ? `, probeError=${cleanup.probeError}` : ''})`
      );
    }
    report(`${id}/stop`, 'PASS', `job ${jobId} pid=${startedMeta.process.pid} killed; no process left running`);
  } catch (error) {
    const jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
    await safeStopJob(client, jobId);
    await settleWithin(launch.promise, 2000);
    report(`${id}/stop`, 'FAIL', error.message, jobId);
  }
}

// Claude steers are delivered after the running turn ('queued'); the next turn answers the steer.
async function checkClaudeSteer(client, ctx, lightModel, report) {
  const beforeIds = new Set(listJobIds(ctx.tempHome));
  let trackedId;
  const deadline = Date.now() + ctx.stepTimeoutMs;
  const remainingMs = () => Math.max(1000, deadline - Date.now());
  const launch = startBackgroundLaunch(
    client,
    'claude_agent',
    {
      prompt: 'Count slowly from 1 to 200, one number per line.',
      cwd: ctx.workDir,
      mode: 'read',
      ...(lightModel ? { model: lightModel } : {}),
      effort: 'low',
    },
    ctx.stepTimeoutMs,
    jid => {
      trackedId ??= jid;
    }
  );
  try {
    let jobId;
    while (Date.now() < deadline) {
      jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
      if (jobId) {
        const meta = readJsonSafe(recordPath(ctx.tempHome, jobId));
        if (meta?.state === 'running' && meta.sessionId) break;
        if (meta && !['queued', 'running'].includes(meta.state)) {
          throw new Error(`job ${jobId} ended (${meta.state}) before steer`);
        }
      }
      if (launch.isSettled()) {
        const settled = await launch.promise;
        throw new Error(
          settled.ok
            ? `job settled (${settled.value?.state}) before steer`
            : `launch failed before steer: ${settled.error.message}`
        );
      }
      await sleep(200);
    }
    if (!jobId) throw new Error('timed out waiting for a running claude turn');

    const steerRes = await callToolJson(
      client,
      'agent_message',
      { jobId, message: 'Stop counting now and reply with the single word steered.' },
      remainingMs()
    );
    if (steerRes.jobId !== jobId || steerRes.delivered !== 'queued') {
      throw new Error(`unexpected steer ack: ${JSON.stringify(steerRes)} (expected delivered=queued)`);
    }
    const finalOutcome = await settleWithin(launch.promise, remainingMs());
    if (finalOutcome?.timeout) throw new Error('steered job did not finish before step timeout');
    if (!finalOutcome.ok) throw new Error(`steered job failed: ${finalOutcome.error.message}`);
    if (finalOutcome.value?.state !== 'completed') {
      throw new Error(`steered job ended with state=${finalOutcome.value?.state}`);
    }
    const finalText = String(finalOutcome.value?.final ?? '');
    if (!/steered/i.test(finalText)) {
      throw new Error(`steered turn did not answer the steer: ${JSON.stringify(singleLine(finalText).slice(0, 80))}`);
    }
    report(
      'claude/steer',
      'PASS',
      `job ${jobId} delivered=${steerRes.delivered}, finalState=${finalOutcome.value.state}, final=${JSON.stringify(singleLine(finalText).slice(0, 40))}`
    );
  } catch (error) {
    const jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
    await safeStopJob(client, jobId);
    await settleWithin(launch.promise, 2000);
    report('claude/steer', 'FAIL', error.message, jobId);
  }
}

// Resume runs `claude --resume <session>` in a new process; the follow-up must remember the first turn.
async function checkClaudeResume(client, ctx, lightModel, report) {
  const beforeIds = new Set(listJobIds(ctx.tempHome));
  let trackedId;
  let resumedId;
  const token = 'PINEAPPLE-7421';
  try {
    const base = { cwd: ctx.workDir, mode: 'read', ...(lightModel ? { model: lightModel } : {}), effort: 'low' };
    const first = await callToolJson(
      client,
      'claude_agent',
      { ...base, prompt: `Remember the code word ${token}. Reply with the single word noted.` },
      ctx.stepTimeoutMs,
      p => {
        trackedId ??= extractJobIdFromProgress(p);
      }
    );
    trackedId ??= first.jobId;
    if (first.state !== 'completed') throw new Error(`first turn ended with state=${first.state}`);
    const firstMeta = readJsonSafe(recordPath(ctx.tempHome, first.jobId));
    if (!firstMeta?.sessionId) throw new Error('first job recorded no sessionId');

    const second = await callToolJson(
      client,
      'agent_message',
      { jobId: first.jobId, message: 'What was the code word? Reply with just the code word.' },
      ctx.stepTimeoutMs,
      p => {
        resumedId ??= extractJobIdFromProgress(p);
      }
    );
    resumedId ??= second.jobId;
    if (!second.jobId || second.jobId === first.jobId) {
      throw new Error(`resume did not start a new job: ${JSON.stringify(second.jobId)}`);
    }
    if (second.state !== 'completed') {
      throw new Error(`resumed job ended with state=${second.state} (${second.error ?? second.reason ?? 'no error'})`);
    }
    if (!String(second.final ?? '').includes(token)) {
      throw new Error(`resumed turn did not remember the first turn: ${JSON.stringify(singleLine(second.final).slice(0, 80))}`);
    }
    const secondMeta = readJsonSafe(recordPath(ctx.tempHome, second.jobId));
    const sessionNote =
      secondMeta?.sessionId === firstMeta.sessionId
        ? `same sessionId ${firstMeta.sessionId}`
        : `sessionId ${firstMeta.sessionId} -> ${secondMeta?.sessionId}`;
    report(
      'claude/resume',
      'PASS',
      `job ${first.jobId} resumed as ${second.jobId} (${sessionNote}), final=${JSON.stringify(singleLine(second.final).slice(0, 40))}`
    );
  } catch (error) {
    const jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
    await safeStopJob(client, resumedId);
    await safeStopJob(client, jobId);
    report('claude/resume', 'FAIL', error.message, resumedId ?? jobId);
  }
}

async function checkCodexSteer(client, ctx, lightModel, report) {
  const beforeIds = new Set(listJobIds(ctx.tempHome));
  let trackedId;
  const deadline = Date.now() + ctx.stepTimeoutMs;
  const remainingMs = () => Math.max(1000, deadline - Date.now());
  const launch = startBackgroundLaunch(
    client,
    'codex_agent',
    {
      prompt: 'Count slowly from 1 to 200, one number per line.',
      cwd: ctx.workDir,
      mode: 'read',
      transport: 'app-server',
      ...(lightModel ? { model: lightModel } : {}),
      effort: 'low',
    },
    ctx.stepTimeoutMs,
    jid => {
      trackedId ??= jid;
    }
  );
  try {
    let jobId;
    while (Date.now() < deadline) {
      jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
      if (jobId) {
        const meta = readJsonSafe(recordPath(ctx.tempHome, jobId));
        if (meta?.state === 'running' && meta.sessionId) {
          let stdout = '';
          try {
            stdout = readFileSync(join(ctx.tempHome, 'jobs', jobId, 'stdout'), 'utf8');
          } catch {
            stdout = '';
          }
          if (stdout.includes('"turn/started"')) break;
        }
        if (meta && !['queued', 'running'].includes(meta.state)) {
          throw new Error(`job ${jobId} ended (${meta.state}) before steer`);
        }
      }
      if (launch.isSettled()) {
        const settled = await launch.promise;
        throw new Error(
          settled.ok
            ? `job settled (${settled.value?.state}) before steer`
            : `launch failed before steer: ${settled.error.message}`
        );
      }
      await sleep(200);
    }
    if (!jobId) throw new Error('timed out waiting for active app-server turn');

    const steerRes = await callToolJson(
      client,
      'agent_message',
      { jobId, message: 'Stop counting now and reply with the single word steered.' },
      remainingMs()
    );
    if (steerRes.jobId !== jobId || steerRes.delivered !== 'mid-turn') {
      throw new Error(`unexpected steer ack: ${JSON.stringify(steerRes)} (expected delivered=mid-turn)`);
    }
    const finalOutcome = await settleWithin(launch.promise, remainingMs());
    if (finalOutcome?.timeout) throw new Error('steered job did not finish before step timeout');
    if (!finalOutcome.ok) throw new Error(`steered job failed: ${finalOutcome.error.message}`);
    if (finalOutcome.value?.state !== 'completed') {
      throw new Error(`steered job ended with state=${finalOutcome.value?.state}`);
    }
    report(
      'codex/steer',
      'PASS',
      `job ${jobId} delivered=${steerRes.delivered}, finalState=${finalOutcome.value.state}`
    );
  } catch (error) {
    const jobId = resolveNewJobId(ctx.tempHome, beforeIds, trackedId);
    await safeStopJob(client, jobId);
    await settleWithin(launch.promise, 2000);
    report('codex/steer', 'FAIL', error.message, jobId);
  }
}

function skipConnector(id, reason, full, report) {
  for (const check of ['usage', 'models', 'plain', 'question', 'stop']) {
    report(`${id}/${check}`, 'SKIP', reason);
  }
  if (id === 'codex' || id === 'claude') {
    report(`${id}/steer`, 'SKIP', full ? reason : 'requires --full');
  }
  if (id === 'claude') report('claude/resume', 'SKIP', full ? reason : 'requires --full');
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const stepTimeoutMs = options.timeoutSec * 1000;
  const realModelsPath = join(homedir(), '.agents-jobs', 'models.json');
  const tempHome = mkdtempSync(join(tmpdir(), 'agents-jobs-smoke-'));
  const workDir = join(tempHome, 'cwd');
  mkdirSync(workDir, { recursive: true });

  let hasModelsRegistry = false;
  if (existsSync(realModelsPath)) {
    copyFileSync(realModelsPath, join(tempHome, 'models.json'));
    hasModelsRegistry = true;
  }
  const registry = hasModelsRegistry ? readJsonSafe(join(tempHome, 'models.json')) : undefined;

  const results = [];
  const report = (name, status, reason, jobId) => {
    const suffix =
      status === 'FAIL' && jobId ? `; jobId=${jobId} record=${recordPath(tempHome, jobId)}` : '';
    results.push({ name, status, reason, jobId });
    console.log(`[${status}] ${name}: ${singleLine(reason)}${suffix}`);
  };

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    env: {
      ...process.env,
      AGENTS_JOBS_HOME: tempHome,
      AGENTS_JOBS_CLAUDE_USAGE_DIR: join(tempHome, 'claude-usage'),
      // The smoke client has no MCP Tasks and checks each job's outcome in one call: opt into blocking.
      AGENTS_JOBS_WAIT: '1',
    },
    stderr: 'pipe',
  });
  let serverStderr = '';
  transport.stderr?.on('data', chunk => {
    serverStderr = (serverStderr + String(chunk)).slice(-4000);
  });

  const client = new Client({ name: 'agents-jobs-smoke', version: '1.0.0' });
  const ctx = { tempHome, workDir, stepTimeoutMs };

  try {
    let healthState;
    try {
      await client.connect(transport, { timeout: stepTimeoutMs });
      healthState = await checkHealth(client, options, stepTimeoutMs, () => serverStderr, report);
    } catch (error) {
      const detail = serverStderr.trim()
        ? `${error.message} | stderr: ${singleLine(serverStderr)}`
        : error.message;
      report('health', 'FAIL', detail);
      healthState = { health: undefined, ready: notReady(), reason: {} };
    }

    for (const id of ALL_CONNECTORS) {
      if (!healthState.health) {
        skipConnector(id, 'skipped because health failed', options.full, report);
        continue;
      }
      if (!options.only.has(id)) {
        skipConnector(id, `excluded by --only ${[...options.only].join(',')}`, options.full, report);
        continue;
      }
      if (!healthState.ready[id]) {
        skipConnector(id, `CLI unavailable: ${healthState.reason[id]}`, options.full, report);
        continue;
      }

      const lightModel = getLightModel(registry, id);
      await checkUsage(client, id, stepTimeoutMs, report);
      checkModels(healthState.health, registry, hasModelsRegistry, id, report);
      await checkPlain(client, ctx, id, lightModel, report);
      await checkQuestion(client, ctx, id, lightModel, report);
      await checkStop(client, ctx, id, lightModel, report);

      if (id === 'codex') {
        if (!options.full) report('codex/steer', 'SKIP', 'requires --full');
        else await checkCodexSteer(client, ctx, lightModel, report);
      }
      if (id === 'claude') {
        if (!options.full) {
          report('claude/steer', 'SKIP', 'requires --full');
          report('claude/resume', 'SKIP', 'requires --full');
        }
        else {
          await checkClaudeSteer(client, ctx, lightModel, report);
          await checkClaudeResume(client, ctx, lightModel, report);
        }
      }
    }
  } finally {
    try { await client.close(); } catch { /* ignore */ }
    try { await transport.close(); } catch { /* ignore */ }

    const failed = results.filter(r => r.status === 'FAIL').length;
    const passed = results.filter(r => r.status === 'PASS').length;
    const skipped = results.filter(r => r.status === 'SKIP').length;
    if (failed > 0) {
      console.log(`Summary: ${passed} passed, ${skipped} skipped, ${failed} failed`);
      console.log(`Kept temp AGENTS_JOBS_HOME for inspection: ${tempHome}`);
      process.exitCode = 1;
    } else if (options.keep) {
      console.log(`Summary: ${passed} passed, ${skipped} skipped, 0 failed`);
      console.log(`Kept temp AGENTS_JOBS_HOME for inspection: ${tempHome}`);
    } else {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      console.log(`Summary: ${passed} passed, ${skipped} skipped, 0 failed`);
    }
  }
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isMain()) {
  run().catch(error => {
    console.error(`[FAIL] smoke: ${error?.stack || error}`);
    process.exitCode = 1;
  });
}

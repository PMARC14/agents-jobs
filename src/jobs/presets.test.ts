import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toJSONSchema } from 'zod';
import { AgyConnector } from '../connectors/agy/agy.js';
import { readConfig, type JobsConfig } from './config.js';
import { JobManager } from './manager.js';
import { JobError } from './errors.js';
import { loadPresets, presetSchema } from './presets.js';
import { fakeConnector, fixture } from './test-helpers.js';
import { registerJobTools, type JobTool } from './tools.js';

const PRESETS = {
  explore: { mode: 'read' },
  implement: { mode: 'trusted', verify: 'true', timeoutMin: 90, stallTimeoutMin: 5 },
  review: { mode: 'read', effort: 'high', promptPrefix: 'Review only.', category: 'review' },
  mapped: { model: { codex: 'codex-model', agy: 'agy-model' } },
  checked: { verify: 'true' },
  deep: { effort: 'ultra' },
  isolated: { mode: 'trusted', worktree: true },
};

async function launcher(
  prefix = 'codex',
  presets: Record<string, unknown> = PRESETS,
  extra: Partial<Parameters<typeof registerJobTools>[3]> = {}
) {
  const f = fixture();
  const connector = fakeConnector(f.script, prefix);
  if (prefix === 'agy')
    Object.assign(connector, {
      unsupportedOptions: { effort: ['ultra'], transport: ['app-server'] },
    });
  const config: JobsConfig = { ...f.config, ...loadPresets(presets) } as JobsConfig;
  const manager = new JobManager(connector, config);
  (manager as any).scheduler.tick = async () => {}; // Jobs stay queued: only the stored record matters.
  const tools: JobTool[] = [];
  registerJobTools(tools, prefix, manager, extra);
  const agent = tools.find(tool => tool.name === `${prefix}_agent`)!;
  const launch = async (args: Record<string, unknown>) =>
    JSON.parse(await agent.execute(agent.prepareArgs!({ cwd: f.home, prompt: 'Task', ...args })));
  return { f, manager, agent, launch };
}

test('loadPresets keeps valid presets and drops full, unknown keys and bad types with one issue each', () => {
  const { presets, issues } = loadPresets({
    ok: { mode: 'trusted', model: { codex: 'm' }, promptPrefix: 'P' },
    yolo: { mode: 'full' },
    extra: { mode: 'read', connector: 'agy' },
    typed: { timeoutMin: 'soon' },
    'bad name': {},
  });
  assert.deepEqual(Object.keys(presets), ['ok']);
  assert.equal(issues.length, 4);
  assert.match(issues.find(issue => issue.startsWith('preset yolo:'))!, /may not set full/);
  assert.match(issues.find(issue => issue.startsWith('preset extra:'))!, /connector/);
  assert.match(issues.find(issue => issue.startsWith('preset typed:'))!, /timeoutMin/);
  assert.deepEqual(loadPresets(['x']).issues.length, 1);
  const tricky = loadPresets(
    JSON.parse(
      '{"__proto__": {"mode": "read"}, "constructor": {"mode": "read"}, "mapped": {"model": {"codx": "m"}}, "check": {"verify": "npm test"}}'
    )
  );
  assert.deepEqual(Object.keys(tricky.presets).sort(), ['check', 'constructor']);
  assert.ok(Object.hasOwn(tricky.presets, 'constructor'));
  assert.ok(tricky.issues.includes('preset __proto__: reserved name; dropped'));
  assert.match(tricky.issues.find(issue => issue.startsWith('preset mapped:'))!, /codx/);
  assert.match(
    tricky.issues.find(issue => issue.startsWith('preset check:'))!,
    /verify needs mode trusted/
  );
  const empty = loadPresets(undefined);
  assert.deepEqual([Object.keys(empty.presets), empty.issues], [[], []]);
});

test('readConfig loads presets without throwing on a bad one', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.home, 'config.json'),
      JSON.stringify({ presets: { explore: { mode: 'read' }, yolo: { mode: 'full' } } })
    );
    const config = readConfig({ AGENTS_JOBS_HOME: f.home });
    assert.deepEqual({ ...config.presets }, { explore: { mode: 'read' } });
    assert.equal(config.presetIssues!.length, 1);
  } finally {
    f.cleanup();
  }
});

test('the launch schema lists only valid preset names, and has no preset option without presets', async () => {
  const withPresets = await launcher('codex', { ...PRESETS, yolo: { mode: 'full' } });
  const without = await launcher('codex', {});
  try {
    const schema = (tool: JobTool) =>
      toJSONSchema(tool.zodSchema, { io: 'input' }) as { properties: Record<string, any> };
    assert.deepEqual(schema(withPresets.agent).properties.preset.enum, Object.keys(PRESETS));
    assert.equal(schema(without.agent).properties.preset, undefined);
  } finally {
    withPresets.f.cleanup();
    without.f.cleanup();
  }
});

test('explicit arguments beat the preset, which beats the schema default', async () => {
  const { f, manager, launch } = await launcher();
  try {
    const result = await launch({ preset: 'implement', timeoutMin: 30 });
    const job = manager.store.get(result.jobId);
    assert.equal(job.preset, 'implement');
    assert.equal(job.mode, 'trusted'); // preset over default read
    assert.equal(job.timeoutMin, 30); // explicit over preset 90
    assert.equal(job.stallTimeoutMin, 5); // preset over default 15
    assert.equal(job.onStall, 'report'); // default where the preset is silent
    assert.equal(job.verifyCommand, 'true');
    assert.equal(result.preset, 'implement');
    assert.equal(result.settings.mode, 'trusted');
    assert.equal(result.settings.timeoutMin, 30);
    const status = (await manager.status(result.jobId)) as any;
    assert.equal(status.preset, 'implement');
    assert.deepEqual(JSON.parse(JSON.stringify(status.settings)), result.settings);
    const replay = await launch({ preset: 'implement', timeoutMin: 30, idempotencyKey: 'k' });
    const again = await launch({ preset: 'implement', timeoutMin: 30, idempotencyKey: 'k' });
    assert.equal(again.reused, true);
    assert.equal(again.jobId, replay.jobId);
    assert.equal(again.preset, 'implement');
    // An explicit value equal to the schema default still beats the preset.
    const explicit = manager.store.get(
      (await launch({ preset: 'isolated', mode: 'read', worktree: false })).jobId
    );
    assert.equal(explicit.mode, 'read');
    assert.equal(explicit.worktree, undefined);
    const plain = await launch({});
    assert.equal(manager.store.get(plain.jobId).preset, undefined);
    assert.equal(plain.settings, undefined);
  } finally {
    f.cleanup();
  }
});

test('an unknown preset is refused, with or without configured presets', async () => {
  const some = await launcher();
  const none = await launcher('codex', {});
  try {
    await assert.rejects(some.launch({ preset: 'nope' }), /Unknown preset: nope/);
    await assert.rejects(none.launch({ preset: 'explore' }), /Unknown preset: explore/);
  } finally {
    some.f.cleanup();
    none.f.cleanup();
  }
});

test('a preset verify with mode read is refused by the existing rule, prefixed with the preset', async () => {
  const { f, manager, launch } = await launcher();
  try {
    await assert.rejects(launch({ preset: 'checked' }), (error: any) => {
      assert.equal(error.reason, 'invalid_arguments');
      assert.match(error.message, /^preset checked: verify .*trusted/);
      return true;
    });
    await assert.rejects(launch({ preset: 'implement', mode: 'read' }), /preset implement: verify/);
    assert.equal(manager.store.list().length, 0);
  } finally {
    f.cleanup();
  }
});

test('agy refuses a preset effort ultra with the normal invalid_arguments error, prefixed', async () => {
  const { f, launch } = await launcher('agy');
  try {
    await assert.rejects(launch({ preset: 'deep' }), (error: any) => {
      assert.equal(error.reason, 'invalid_arguments');
      assert.match(error.message, /^preset deep: effort/);
      return true;
    });
  } finally {
    f.cleanup();
  }
});

test('preset launches check the schema before the transport, and both errors name the preset', async () => {
  const { f, launch } = await launcher('agy');
  try {
    await assert.rejects(
      launch({ preset: 'explore', transport: 'app-server' }),
      /^JobError: preset explore: .*transport/
    );
    await assert.rejects(
      launch({ preset: 'explore', transport: 'app-server', timeoutMin: -2 }),
      /^JobError: preset explore: timeoutMin: /
    );
    await assert.rejects(
      launch({ preset: 'explore', prompt: undefined }),
      /^JobError: preset explore: Provide exactly one/
    );
  } finally {
    f.cleanup();
  }
});

test('a connector validator failure on a preset launch is prefixed', async () => {
  const { f, launch } = await launcher('codex', PRESETS, {
    validate: args => {
      if (args.effort === 'high')
        throw new JobError('invalid_arguments', 'codex does not support effort: high');
    },
  });
  try {
    await assert.rejects(launch({ preset: 'review' }), /^JobError: preset review: codex does not/);
  } finally {
    f.cleanup();
  }
});

test('a per-connector model map resolves by connector, and a missing entry keeps the default', async () => {
  const codex = await launcher('codex');
  const claude = await launcher('claude');
  try {
    const a = await codex.launch({ preset: 'mapped' });
    assert.equal(codex.manager.store.get(a.jobId).model, 'codex-model');
    const b = await codex.launch({ preset: 'mapped', model: 'explicit' });
    assert.equal(codex.manager.store.get(b.jobId).model, 'explicit');
    const c = await claude.launch({ preset: 'mapped' });
    assert.notEqual(claude.manager.store.get(c.jobId).model, 'codex-model');
  } finally {
    codex.f.cleanup();
    claude.f.cleanup();
  }
});

test('promptPrefix goes between the hand-off and the prompt, once, and a retry keeps it without reapplying', async () => {
  const { f, manager, launch } = await launcher();
  try {
    const result = await launch({ preset: 'review', handoff: { summary: 'Context so far.' } });
    const prompt = manager.store.read(result.jobId, 'prompt');
    const handoff = prompt.indexOf('Context so far.');
    const prefix = prompt.indexOf('Review only.');
    assert.ok(handoff >= 0 && handoff < prefix, prompt);
    assert.ok(prompt.indexOf('Review only.\n\nTask') === prefix, prompt);
    assert.equal(prompt.split('Review only.').length, 2);
    assert.equal(manager.store.get(result.jobId).usage?.category, 'review');
    manager.store.write({ ...manager.store.get(result.jobId), state: 'failed', finishedAt: 1 });
    const retried = (await manager.requeue(result.jobId)) as any;
    assert.equal(retried.preset, 'review');
    assert.equal(retried.settings.effort, 'high');
    const retry = manager.store.get(retried.jobId);
    assert.equal(retry.preset, 'review');
    assert.equal(retry.effort, 'high');
    assert.equal(manager.store.read(retried.jobId, 'prompt').split('Review only.').length, 2);
  } finally {
    f.cleanup();
  }
});

test('only argument errors get the preset prefix: the launch cap does not', async () => {
  const { f, manager, launch } = await launcher();
  try {
    manager.config.maxLaunchesPerHour = 1;
    await launch({});
    await assert.rejects(launch({ preset: 'explore' }), (error: Error) => {
      assert.match(error.message, /^Hourly launch cap reached/);
      return true;
    });
  } finally {
    f.cleanup();
  }
});

test('a follow-up inherits category and preset from its job and does not reapply the prompt prefix', async () => {
  const { f, manager, launch } = await launcher();
  try {
    const first = await launch({ preset: 'review' });
    manager.store.write({
      ...manager.store.get(first.jobId),
      state: 'completed',
      sessionId: 'fake-session',
      finishedAt: Date.now(),
    });
    const next = (await manager.start({ prompt: 'More', cwd: f.home }, first.jobId)) as {
      jobId: string;
    };
    const job = manager.store.get(next.jobId);
    assert.equal(job.followUpOf, first.jobId);
    assert.equal(job.usage?.category, 'review');
    assert.equal(job.preset, 'review');
    assert.equal(job.effort, 'high');
    assert.doesNotMatch(manager.store.read(next.jobId, 'prompt'), /Review only\./);
  } finally {
    f.cleanup();
  }
});

test('every preset key except promptPrefix is a launch option with the same values and bounds', async () => {
  const { f, agent } = await launcher();
  try {
    const launchProps = (toJSONSchema(agent.zodSchema, { io: 'input' }) as any).properties;
    const presetProps = (toJSONSchema(presetSchema, { io: 'input' }) as any).properties;
    for (const [key, spec] of Object.entries<any>(presetProps)) {
      if (key === 'promptPrefix') continue;
      const option = launchProps[key];
      assert.ok(option, `${key} is not a launch option`);
      if (key === 'model') continue; // A string or a per-connector map; launch takes the string.
      const expected =
        key === 'mode' ? option.enum.filter((value: string) => value !== 'full') : option.enum;
      assert.deepEqual(spec.enum, expected, `${key} values`);
      assert.equal(spec.type, option.type, `${key} type`);
      for (const bound of ['minimum', 'exclusiveMinimum', 'minLength'])
        assert.equal(spec[bound], option[bound], `${key} ${bound}`);
    }
  } finally {
    f.cleanup();
  }
});

test('a launch prerequisite failure (no agy approval hook) stays an internal error without the prefix', async () => {
  const { f, manager, launch } = await launcher('agy', {
    ask: { approvals: 'on-request', mode: 'write' },
  });
  const agy = new AgyConnector();
  (agy as any).hooksConfigPath = join(f.home, 'no-hooks.json');
  Object.assign(manager.connector, { validateLaunch: agy.validateLaunch.bind(agy) });
  try {
    await assert.rejects(launch({ preset: 'ask' }), (error: Error) => {
      assert.ok(!(error instanceof JobError));
      assert.match(error.message, /^agy PreToolUse hook/);
      return true;
    });
  } finally {
    f.cleanup();
  }
});

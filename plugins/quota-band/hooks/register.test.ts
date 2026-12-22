import { expect, test } from 'claude-code/testing'

declare function setTimeout(callback: (value?: unknown) => void, ms: number): unknown

import {
  REFRESH_ERROR,
  REFRESH_FAILED,
  UPDATE_NOTICE,
  VERSION,
  cacheProvider,
  formatBandText,
  jobsText,
  joinPath,
  lastRefreshFailed,
  needsProbe,
  parse,
  register,
  repoRootFromEntry,
  shownMeters,
  summarize,
  validateLayout,
} from './register'

// Real quota-meters output, captured 2026-11-01.
const SAMPLE = `Codex plus (as of 381 min ago):
  5-hour                 [....................]   0.0%  (window has reset since)
  weekly                 [########............]  39.0%  resets Thu Nov 05 08:46 (in 105h26m)
agy (as of 0 min ago):
  Gemini weekly          [....................]   0.0%  resets Sat Nov 07 19:17 (in 163h57m)
  Gemini 5-hour          [....................]   0.0%  resets Sun Nov 01 04:19 (in 4h59m)
  Claude and GPT weekly  [....................]   0.0%  resets Sat Nov 07 23:19 (in 167h59m)
  Claude and GPT 5-hour  [....................]   0.0%  resets Sun Nov 01 04:19 (in 4h59m)
`

test('parses every provider and meter, marking reset windows as stale', () => {
  const providers = parse(SAMPLE)
  expect(providers.map(p => p.name)).toEqual(['codex', 'agy'])
  expect(providers[0]!.meters[0]).toEqual({ label: '5-hour', percent: 0, isStale: true })
  expect(providers[1]!.meters.length).toBe(4)
})

test('summarizes into one compact line', () => {
  expect(summarize(parse(SAMPLE))).toBe(
    'codex 5h ↺ · wk 39% │ agy gem 5h 0% · wk 0%',
  )
})

test('ignores output with no meters', () => {
  expect(parse('agy: usage unavailable (agy missing, signed out, or the query failed)\n')).toEqual([])
})


test('reads shared caches and rejects invalid placement', () => {
  const provider = cacheProvider('codex', { ok: true, parsed: { rateLimits: { primary: { usedPercent: 42 }, secondary: { usedPercent: 8 } } } })
  expect(summarize(provider ? [provider] : [])).toBe('codex 5h 42% \u00b7 wk 8%')
  const providerMcp = cacheProvider('codex', { ok: true, parsed: { available: true, plan: 'plus', fiveHour: { usedPercent: 42 }, weekly: { usedPercent: 8 } } })
  expect(summarize(providerMcp ? [providerMcp] : [])).toBe('codex 5h 42% \u00b7 wk 8%')
  expect(cacheProvider('agy', {ok: false})).toBe(null)
  let message = ''
  try { validateLayout({model: 'band'}) } catch (error) { message = String(error) }
  expect(message.includes('band cannot see session data')).toBe(true)
})

test('a hidden meter at 99% does not count as shown', () => {
  const agy = { name: 'agy', meters: [
    { label: 'Gemini 5-hour', percent: 3, isStale: false },
    { label: 'Claude and GPT weekly', percent: 99, isStale: false },
    { label: 'Claude and GPT 5-hour', percent: 0, isStale: false },
  ] }
  expect(shownMeters(agy).map(m => m.label)).toEqual(['Gemini 5-hour'])
})

test('old cache snapshots show their age and passed resets show as reset', () => {
  const now = Date.parse('2026-11-08T05:00:00Z')
  const codex = cacheProvider('codex', { ok: true, parsed: { fiveHour: { usedPercent: 99, resetsAt: now / 1000 - 60 }, weekly: { usedPercent: 42, resetsAt: now / 1000 + 3600 } } }, now)!
  codex.ageMin = 40
  expect(summarize([codex])).toBe('codex 5h ↺ · wk 42% (40m ago)')
})

test('asks for a usage probe only when a snapshot is old or missing, at most every 5 minutes', () => {
  const min = 60_000, now = 100 * min
  expect(needsProbe([now - 2 * min, now - 4 * min], now, 0)).toBe(false)
  expect(needsProbe([now - 2 * min, now - 5 * min], now, 0)).toBe(true)
  expect(needsProbe([undefined], now, 0)).toBe(true)
  expect(needsProbe([now - 60 * min], now, now - 4 * min)).toBe(false)
  expect(needsProbe([now - 60 * min], now, now - 5 * min)).toBe(true)
  expect(needsProbe([], now, 0)).toBe(false)
})

test('validates line3, rejects unknown items, and keeps session-only widgets out of the band', () => {
  validateLayout({ 'block-usage': 'line2', 'weekly-usage': 'line2', 'claude-status': 'line3' })
  for (const key of ['block-usage', 'weekly-usage']) {
    let message = ''
    try { validateLayout({ [key]: 'band' }) } catch (error) { message = String(error) }
    expect(message.includes('band cannot see session data')).toBe(true)
  }
  let unknown = ''
  try { validateLayout({ 'unknown-item': 'band' }) } catch (error) { unknown = String(error) }
  expect(unknown.includes('Unknown layout item: unknown-item')).toBe(true)
})

test('joins Windows and Linux paths with forward slashes', () => {
  expect(joinPath('C:\\Users\\me\\', '/cache/', 'usage.json')).toBe('C:/Users/me/cache/usage.json')
  expect(joinPath('/tmp/', 'cache/codex-usage.json')).toBe('/tmp/cache/codex-usage.json')
  expect(joinPath('/', 'jobs')).toBe('/jobs')
})


test('retained pauses stay visible while superseded input history does not count', async () => {
  const records: Record<string, unknown> = {
    'old-pause': { state: 'paused', awaitingInput: { qid: 'open' } },
    superseded: { state: 'killed', reason: 'superseded', awaitingInput: { qid: 'old' } },
    cleanup: { state: 'failed', reserved: true },
  }
  const engine = { fs: {
    async list() { return Object.keys(records).map(name => ({ kind: 'dir', name })) },
    async read(path: string) { return JSON.stringify(records[path.split('/').slice(-2)[0]!]) },
    async stat() { return { mtimeMs: 0 } },
  } } as any
  expect(await jobsText(engine, '/jobs-home', Date.now())).toBe('jobs 1\u25b6 1\u23f8 ?')
  delete records['old-pause']
  expect(await jobsText(engine, '/jobs-home', Date.now())).toBe('jobs 1\u25b6')
})

test('raw agy bucket reset timestamps are honored', () => {
  const now = Date.now()
  const provider = cacheProvider('agy', { parsed: { command: { data: { groups: [
    { name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.1, reset_time: new Date(now - 1000).toISOString() }] },
  ] } } } }, now)!
  expect(summarize([provider])).toBe('agy gem 5h \u21ba · wk –')
})

test('failure sidecar with ISO timestamp backs off probes even when main cache is missing or has invalid takenAt', async () => {
  const handlers: Record<string, any> = {}
  register(((event: string, ...rest: any[]) => {
    handlers[event] = rest[rest.length - 1]
  }) as any, {} as any)

  const now = Date.parse('2026-11-22T12:00:00Z')
  const recentIso = new Date(now - 2 * 60 * 1000).toISOString()
  const files: Record<string, string> = {
    '/home/.config/agent-ui/layout.json': JSON.stringify({ 'codex-quota': 'band', 'agy-quota': 'band', jobs: 'off' }),
    // codex-usage.json intentionally absent; only ISO-timestamped failure sidecar exists
    '/jobs/cache/codex-usage.failure.json': JSON.stringify({ ok: false, takenAt: recentIso }),
    // agy-usage.json has unparseable takenAt; recent ISO-timestamped failure sidecar exists
    '/jobs/cache/agy-usage.json': JSON.stringify({ ok: true, takenAt: 'not-a-date', parsed: { groups: [] } }),
    '/jobs/cache/agy-usage.failure.json': JSON.stringify({ ok: false, takenAt: recentIso }),
  }
  const envMap: Record<string, string> = { HOME: '/home', AGENTS_JOBS_HOME: '/jobs' }
  let probeCalls = 0
  const engine = {
    clock: { now: async () => now, every: () => {} },
    command: { register: async () => {} },
    env: { get: async (k: string) => envMap[k] },
    fs: {
      exists: async (p: string) => p in files,
      read: async (p: string) => {
        if (!(p in files)) throw new Error(`ENOENT: ${p}`)
        return files[p]
      },
      list: async () => [],
    },
    process: { run: async () => { probeCalls++; return { exitCode: 0, stdout: '', stderr: '' } } },
    ui: { log: () => {} },
  } as any

  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(probeCalls).toBe(0)

  // Once the failure sidecar is older than 5 minutes, a probe IS requested.
  const staleIso = new Date(now - 6 * 60 * 1000).toISOString()
  files['/jobs/cache/codex-usage.failure.json'] = JSON.stringify({ ok: false, takenAt: staleIso })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(probeCalls).toBe(1)
})

test('a missing install.json nodePath falls back to node on PATH, and a failed refresh is flagged', async () => {
  const handlers: Record<string, any> = {}
  register(((event: string, ...rest: any[]) => { handlers[event] = rest[rest.length - 1] }) as any, {} as any)
  const now = Date.parse('2026-12-10T12:00:00Z')
  const files: Record<string, string> = {
    '/home/.config/agent-ui/layout.json': JSON.stringify({ 'codex-quota': 'band', 'agy-quota': 'off', jobs: 'off' }),
    '/home/.config/agent-ui/install.json': JSON.stringify({ nodePath: 'C:/removed/nvm/.nodejs/node.exe' }),
  }
  const calls: string[][] = []
  let exitCode = 1
  const engine = {
    clock: { now: async () => now, every: () => {} },
    command: { register: async () => {} },
    env: { get: async (k: string) => ({ HOME: '/home', AGENTS_JOBS_HOME: '/jobs' } as Record<string, string>)[k] },
    fs: {
      exists: async (p: string) => p in files,
      read: async (p: string) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return files[p] },
      list: async () => [],
    },
    process: { run: async (argv: string[]) => { calls.push(argv); return { exitCode, stdout: '', stderr: 'boom' } } },
    ui: { log: () => {} },
  } as any
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(calls.length).toBe(1)
  expect(calls[0]![0]).toBe('node')
  expect(lastRefreshFailed()).toBe(true)
})

function wire() {
  const handlers: Record<string, any> = {}
  register(((event: string, ...rest: any[]) => {
    const key = rest.length === 2 && rest[0]?.command ? `${event}:${rest[0].command}` : event
    handlers[key] = rest[rest.length - 1]
  }) as any, {} as any)
  return handlers
}

function elementText(node: any): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(elementText).join('')
  if (node.props?.children !== undefined) return elementText(node.props.children)
  if (node.children !== undefined) return elementText(node.children)
  return ''
}

function makeEngine(opts: {
  now: () => number
  files: Record<string, string>
  readHook?: (p: string) => string | undefined
  onRun?: (argv: string[]) => { exitCode: number; stdout: string; stderr: string }
  logs?: string[]
}) {
  const atoms = new Map<string, { value: any; version: number }>()
  return {
    clock: { now: async () => opts.now(), every: () => {} },
    command: { register: async () => {} },
    env: { get: async (k: string) => ({ HOME: '/home', AGENTS_JOBS_HOME: '/jobs' } as Record<string, string>)[k] },
    state: {
      get: async (addr: { plugin: string; key: string }) => {
        const entry = atoms.get(`${addr.plugin}:${addr.key}`)
        return entry ? { value: entry.value, version: entry.version } : { value: undefined, version: 0 }
      },
      set: async (addr: { plugin: string; key: string }, value: any, options?: { ifVersion?: number }) => {
        const k = `${addr.plugin}:${addr.key}`
        const current = atoms.get(k)
        const currentVersion = current?.version ?? 0
        if (options?.ifVersion !== undefined && options.ifVersion !== currentVersion) {
          return { isSet: false, version: currentVersion }
        }
        const nextVersion = currentVersion + 1
        atoms.set(k, { value, version: nextVersion })
        return { isSet: true, version: nextVersion }
      },
    },
    fs: {
      exists: async (p: string) => p in opts.files,
      read: async (p: string) => {
        if (opts.readHook) {
          const out = opts.readHook(p)
          if (out !== undefined) return out
        }
        if (!(p in opts.files)) throw new Error(`ENOENT: ${p}`)
        return opts.files[p]
      },
      write: async () => {},
      list: async () => [],
    },
    process: { run: async (argv: string[]) => opts.onRun ? opts.onRun(argv) : { exitCode: 0, stdout: '', stderr: '' } },
    ui: {
      log: (msg: string) => { opts.logs?.push(msg) },
      resolve: () => ({ Box: 'Box', Text: 'Text' }),
    },
  } as any
}

test('unknown layout key or placement is ignored on refresh and still renders the band, while /ui-layout stays strict', async () => {
  const handlers = wire()
  let now = Date.parse('2026-12-20T12:00:00Z')
  const logs: string[] = []
  const files: Record<string, string> = {
    '/home/.config/agent-ui/layout.json': JSON.stringify({
      'codex-quota': 'band',
      'agy-quota': 'off',
      jobs: 'off',
      'future-widget': 'line1',
      'claude-status': 'band',
      model: 'line9',
    }),
    '/jobs/cache/codex-usage.json': JSON.stringify({
      ok: true,
      takenAt: now - 60_000,
      parsed: { fiveHour: { usedPercent: 25, resetsAt: now / 1000 + 3600 }, weekly: { usedPercent: 10, resetsAt: now / 1000 + 7200 } },
    }),
  }
  const engine = makeEngine({ now: () => now, files, logs })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  const rendered = elementText(await handlers['ui.render'](engine, { props: {} }, async () => null))
  expect(rendered).toBe('codex 5h 25% · wk 10%')
  for (const key of ['future-widget', 'claude-status', 'model']) expect(logs.some(m => m.includes(key))).toBe(true)

  const layoutOut = await handlers['command.run:ui-layout'](engine, { args: '' })
  expect(layoutOut.text.includes('Invalid placement for model')).toBe(true)
})

test('a throwing $.fs.read shows a visible marker with the last text and growing age at render time', async () => {
  const handlers = wire()
  let now = Date.parse('2026-12-21T12:00:00Z')
  const takenAt = now - 5 * 60_000
  const files: Record<string, string> = {
    '/home/.config/agent-ui/layout.json': JSON.stringify({ 'codex-quota': 'band', 'agy-quota': 'off', jobs: 'off' }),
    '/jobs/cache/codex-usage.json': JSON.stringify({
      ok: true,
      takenAt,
      parsed: { fiveHour: { usedPercent: 30, resetsAt: now / 1000 + 36000 }, weekly: { usedPercent: 12, resetsAt: now / 1000 + 72000 } },
    }),
  }
  let failRead = false
  const engine = makeEngine({
    now: () => now,
    files,
    readHook: p => { if (failRead && p.endsWith('layout.json')) throw new Error('EACCES'); return undefined },
  })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(elementText(await handlers['ui.render'](engine, { props: {} }, async () => null))).toBe('codex 5h 30% · wk 12%')

  // Simulate refresh failing 25 minutes later (snapshot is now 30m old).
  failRead = true
  now += 25 * 60_000
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  const frozenText = elementText(await handlers['ui.render'](engine, { props: {} }, async () => null))
  expect(frozenText).toBe(`codex 5h 30% · wk 12% (30m ago) │ ${REFRESH_ERROR}`)

  // Age grows at render time even without another successful refresh.
  now += 15 * 60_000
  const olderText = elementText(await handlers['ui.render'](engine, { props: {} }, async () => null))
  expect(olderText).toBe(`codex 5h 30% · wk 12% (45m ago) │ ${REFRESH_ERROR}`)

  // Direct summarize check for takenAt age computation.
  expect(summarize([{ name: 'codex', takenAt, meters: [{ label: '5-hour', percent: 30, isStale: false }] }], takenAt + 20 * 60_000)).toBe('codex 5h 30% · wk – (20m ago)')
  expect(formatBandText({ providers: [], takenAt, refreshError: REFRESH_ERROR }, takenAt)).toBe(REFRESH_ERROR)
})

test('refreshFailed stays set with stale cache and clears once every shown snapshot is under 15 minutes old', async () => {
  const handlers = wire()
  let now = Date.parse('2026-12-22T12:00:00Z')
  const files: Record<string, string> = {
    '/home/.config/agent-ui/layout.json': JSON.stringify({ 'codex-quota': 'band', 'agy-quota': 'off', jobs: 'off' }),
    '/jobs/cache/codex-usage.json': JSON.stringify({
      ok: true,
      takenAt: now - 30 * 60_000,
      parsed: { fiveHour: { usedPercent: 10, resetsAt: now / 1000 + 3600 } },
    }),
  }
  const engine = makeEngine({
    now: () => now,
    files,
    onRun: () => ({ exitCode: 1, stdout: '', stderr: 'fail' }),
  })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(lastRefreshFailed()).toBe(true)
  expect(elementText(await handlers['ui.render'](engine, { props: {} }, async () => null)).includes(REFRESH_FAILED)).toBe(true)

  // A fresh failure sidecar alone must not clear refreshFailed when the snapshot is still old.
  files['/jobs/cache/codex-usage.failure.json'] = JSON.stringify({ ok: false, takenAt: now - 60_000 })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(lastRefreshFailed()).toBe(true)

  // Once the shown snapshot is under 15 minutes old, refreshFailed clears.
  files['/jobs/cache/codex-usage.json'] = JSON.stringify({
    ok: true,
    takenAt: now - 2 * 60_000,
    parsed: { fiveHour: { usedPercent: 15, resetsAt: now / 1000 + 3600 } },
  })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(lastRefreshFailed()).toBe(false)
  expect(elementText(await handlers['ui.render'](engine, { props: {} }, async () => null)).includes(REFRESH_FAILED)).toBe(false)
})

test('version mismatch against the checkout plugin.json shows the reload notice and handles a missing checkout', async () => {
  expect(repoRootFromEntry('C:\\Users\\me\\Git\\agents-jobs\\dist\\index.js')).toBe('C:/Users/me/Git/agents-jobs')
  expect(repoRootFromEntry('/home/me/agents-jobs/dist/index.js')).toBe('/home/me/agents-jobs')
  expect(repoRootFromEntry('/other/script.mjs')).toBe(null)
  expect(repoRootFromEntry(undefined)).toBe(null)

  const handlers = wire()
  const now = Date.parse('2026-12-23T12:00:00Z')
  const files: Record<string, string> = {
    '/home/.config/agent-ui/layout.json': JSON.stringify({ 'codex-quota': 'band', 'agy-quota': 'off', jobs: 'off' }),
    '/jobs/cache/codex-usage.json': JSON.stringify({
      ok: true,
      takenAt: now - 60_000,
      parsed: { fiveHour: { usedPercent: 5, resetsAt: now / 1000 + 3600 } },
    }),
  }
  const engine = makeEngine({ now: () => now, files })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(elementText(await handlers['ui.render'](engine, { props: {} }, async () => null)).includes(UPDATE_NOTICE)).toBe(false)

  // Matching version: no notice.
  files['/home/Git/agents-jobs/plugins/quota-band/.claude-plugin/plugin.json'] = JSON.stringify({ name: 'quota-band', version: VERSION })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(elementText(await handlers['ui.render'](engine, { props: {} }, async () => null)).includes(UPDATE_NOTICE)).toBe(false)

  // Newer version on disk: show notice.
  files['/home/Git/agents-jobs/plugins/quota-band/.claude-plugin/plugin.json'] = JSON.stringify({ name: 'quota-band', version: '9.9.9' })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(elementText(await handlers['ui.render'](engine, { props: {} }, async () => null)).includes(UPDATE_NOTICE)).toBe(true)
})

test('a 10-minute snapshot triggers a probe without an age marker, and failure stamps back off for 5 minutes', async () => {
  const handlers = wire()
  const now = Date.parse('2026-12-24T12:00:00Z')
  const files: Record<string, string> = {
    '/home/.config/agent-ui/layout.json': JSON.stringify({ 'codex-quota': 'band', 'agy-quota': 'off', jobs: 'off' }),
    '/jobs/cache/codex-usage.json': JSON.stringify({
      ok: true,
      takenAt: now - 10 * 60_000,
      parsed: { fiveHour: { usedPercent: 18, resetsAt: now / 1000 + 3600 } },
    }),
    // 6-minute-old failure stamp must NOT suppress the probe.
    '/jobs/cache/codex-usage.failure.json': JSON.stringify({ ok: false, takenAt: now - 6 * 60_000 }),
  }
  let probeCalls = 0
  const engine = makeEngine({
    now: () => now,
    files,
    onRun: () => { probeCalls++; return { exitCode: 0, stdout: '', stderr: '' } },
  })
  await handlers['session.start'](engine, {}, async () => {})
  await new Promise(r => setTimeout(r, 20))
  expect(probeCalls).toBe(1)
  expect(elementText(await handlers['ui.render'](engine, { props: {} }, async () => null))).toBe('codex 5h 18% · wk –')
})

test('/ui-layout without a status-line installer explains itself and writes nothing', async () => {
  const handlers = wire()
  const files: Record<string, string> = {}
  const engine = makeEngine({ now: () => Date.parse('2026-12-21T12:00:00Z'), files })
  const out = await handlers['command.run:ui-layout'](engine, { args: 'jobs off' })
  expect(out.text).toContain('needs a status-line installer')
  expect(Object.keys(files).some(f => f.endsWith('layout.json'))).toBe(false)
})

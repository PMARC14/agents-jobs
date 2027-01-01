import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Meter, Provider, Quota } from '../types'

// Read cached quota snapshots; only Codex and agy request shared usage refreshes.
const quota = atom({ plugin: 'quota-band', key: 'quota' } as const, null)
const isHidden = atom({ plugin: 'quota-band', key: 'isHidden' } as const, false)

export const VERSION = '0.3.0'
const REFRESH_MS = 3 * 60 * 1000
const PROBE_AFTER_MS = 5 * 60 * 1000
const STALE_AFTER_MS = 15 * 60 * 1000
const METER = /^\s{2}(.+?)\s+\[[#.]+\]\s+([\d.]+)%(.*)$/

/** Turns quota-meters' text into providers; unknown lines are ignored. */
export function parse(text: string): Provider[] {
  const providers: Provider[] = []
  for (const line of text.split(/\r?\n/)) {
    const header = /^(Codex|agy)\b.*:\s*$/.exec(line)
    if (header) {
      providers.push({ name: header[1]!.toLowerCase(), meters: [] })
      continue
    }
    const m = METER.exec(line)
    const current = providers[providers.length - 1]
    if (m && current) {
      const meter: Meter = { label: m[1]!.trim(), percent: Number(m[2]), isStale: m[3]!.includes('reset since') }
      current.meters.push(meter)
    }
  }
  return providers
}

function pct(meter: Meter | undefined): string {
  if (!meter) return '–'
  // A passed reset leaves the current usage unknown until the next probe.
  return meter.isStale ? '↺' : `${Math.round(meter.percent)}%`
}

/** The meters the band actually shows; only these may turn it yellow. */
export function shownMeters(p: Provider): Meter[] {
  const labels = p.name === 'agy'
    ? ['Gemini 5-hour', 'Gemini weekly']
    : ['5-hour', 'weekly']
  return p.meters.filter(m => labels.includes(m.label))
}

/** One compact line: codex … │ agy gem …. Computes age from takenAt when nowMs is passed. */
export function summarize(providers: Provider[], nowMs?: number): string {
  const parts: string[] = []
  for (const p of providers) {
    const ageMin = nowMs !== undefined && p.takenAt !== undefined
      ? (nowMs - p.takenAt > STALE_AFTER_MS ? Math.round((nowMs - p.takenAt) / 60000) : undefined)
      : p.ageMin
    const age = ageMin === undefined ? '' : ageMin >= 120 ? ` (${Math.round(ageMin / 60)}h ago)` : ` (${ageMin}m ago)`
    const find = (label: string) => p.meters.find(m => m.label === label)
    if (p.name === 'agy') {
      const s = `agy gem 5h ${pct(find('Gemini 5-hour'))} · wk ${pct(find('Gemini weekly'))}`
      parts.push(s + age)
    } else {
      parts.push(`${p.name} 5h ${pct(find('5-hour'))} · wk ${pct(find('weekly'))}${age}`)
    }
  }
  return parts.join(' │ ')
}

/** Formats the full band line from stored state, computing snapshot ages at nowMs. */
export function formatBandText(q: NonNullable<Quota>, nowMs?: number): string {
  return [
    summarize(q.providers, nowMs),
    q.refreshError ?? '',
    q.refreshFailed ? REFRESH_FAILED : '',
    q.updateNotice ?? '',
    q.jobs ?? '',
  ].filter(Boolean).join(' \u2502 ')
}

const defaults: Record<string, string> = {
  'codex-quota': 'band', 'agy-quota': 'band', jobs: 'band',
  model: 'line1', thinking: 'line1', 'block-reset': 'line1', 'weekly-reset': 'off', context: 'line1', hold: 'line1',
  'git-branch': 'line2', 'git-worktree': 'line2', 'git-changes': 'line2', 'block-usage': 'line2', 'weekly-usage': 'line2',
  'claude-status': 'line2', 'session-cost': 'off',
}
export function validateLayout(value: Record<string, string>): void {
  for (const key of Object.keys(value)) {
    if (!(key in defaults)) throw Error(`Unknown layout item: ${key}`)
    if (!['band', 'line1', 'line2', 'line3', 'off'].includes(value[key]!)) throw Error(`Invalid placement for ${key}`)
    if (value[key] === 'band' && !['codex-quota', 'agy-quota', 'jobs', 'hold'].includes(key))
      throw Error(`${key} cannot go in the band: the band cannot see session data`)
  }
}
export function joinPath(...parts: string[]): string {
  return parts.map((part, i) => part.replace(/\\/g, '/').replace(i ? /^\/+|\/+$/g : /\/+$/g, '')).join('/')
}
async function home($: EngineInterface): Promise<string> {
  return joinPath((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '')
}
/** The agents-jobs checkout that holds this plugin, from its server entry (`<repo>/dist/index.js`). */
export function repoRootFromEntry(entry: unknown): string | null {
  if (typeof entry !== 'string' || !entry.trim()) return null
  const normalized = entry.replace(/\\/g, '/')
  const suffix = '/dist/index.js'
  if (!normalized.endsWith(suffix)) return null
  return normalized.slice(0, -suffix.length) || '/'
}
async function serverEntry($: EngineInterface, h: string): Promise<string> {
  return joinPath((await $.env.get('AGENTS_JOBS_ENTRY')) || joinPath(h, 'Git/agents-jobs/dist/index.js'))
}
async function readInstall($: EngineInterface, h: string): Promise<any> {
  try { return JSON.parse(await $.fs.read(joinPath(h, '.config/agent-ui/install.json'))) }
  catch { return null }
}
async function installNodePath($: EngineInterface, install: any): Promise<string> {
  try {
    // A removed Node (nvm uninstalled, fnm default changed) must not stop refreshes: use node on PATH.
    if (typeof install?.nodePath === 'string' && install.nodePath.trim() && (await $.fs.exists(joinPath(install.nodePath)))) return joinPath(install.nodePath)
  } catch { /* fall back to node on PATH */ }
  return 'node'
}
async function readUpdateNotice($: EngineInterface, entry: string): Promise<string | undefined> {
  try {
    const repoRoot = repoRootFromEntry(entry)
    if (!repoRoot) return undefined
    const plugin = JSON.parse(await $.fs.read(joinPath(repoRoot, 'plugins/quota-band/.claude-plugin/plugin.json')))
    if (typeof plugin?.version === 'string' && plugin.version && plugin.version !== VERSION) {
      return UPDATE_NOTICE
    }
  } catch { /* no checkout or plugin.json means no update check */ }
  return undefined
}
async function layout($: EngineInterface, strict = false): Promise<Record<string, string>> {
  const file = joinPath(await home($), '.config/agent-ui/layout.json')
  if (!(await $.fs.exists(file))) return { ...defaults }
  // Items added in later versions fall back to their default placement.
  const raw = JSON.parse(await $.fs.read(file))
  if (strict) {
    const value = { ...defaults, ...raw }
    validateLayout(value)
    return value
  }
  const value: Record<string, string> = { ...defaults }
  const dropped: string[] = []
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, placement] of Object.entries(raw)) {
      // A newer version may add items or allow new placements: keep the default instead of failing.
      try { validateLayout({ [key]: placement as string }); value[key] = placement as string }
      catch { dropped.push(key) }
    }
  }
  if (dropped.length) {
    $.ui.log(`quota-band: ignoring unsupported layout item(s): ${dropped.join(', ')}`, { to: 'debug' })
  }
  return value
}
export function cacheProvider(name: string, data: any, nowMs = Date.now()): Provider | null {
  if (!data || data.ok === false) return null
  let parsed = data.parsed
  if (!parsed && data.raw) { try { parsed = JSON.parse(data.raw) } catch { return null } }
  if (!parsed) return null
  const meters: Meter[] = []
  // A window whose reset time has passed is unknown, not current; it shows as reset (↺).
  const passed = (w: any) => { const raw = w?.resetsAt ?? w?.resets_at ?? w?.reset_time; const t = Number(raw); const ms = Number.isFinite(t) && t > 0 ? (t < 1e11 ? t * 1000 : t) : Date.parse(raw); return Number.isFinite(ms) && ms <= nowMs }
  const add = (label: string, percent: number | undefined, window?: any) => {
    if (typeof percent === 'number') meters.push({ label, percent, isStale: passed(window) })
  }
  if (name === 'codex') {
    const rl = parsed.rateLimitsByLimitId?.codex ?? parsed.rateLimits ?? parsed
    const p5h = parsed.fiveHour ?? rl.primary ?? rl['5-hour']
    const pwk = parsed.weekly ?? rl.secondary ?? rl['weekly']
    add('5-hour', p5h?.usedPercent ?? p5h?.used_percent ?? (typeof p5h === 'number' ? p5h : undefined), p5h)
    add('weekly', pwk?.usedPercent ?? pwk?.used_percent ?? (typeof pwk === 'number' ? pwk : undefined), pwk)
  } else {
    const groups = parsed.groups ?? parsed.command?.data?.groups ?? []
    for (const g of groups) {
      // Retired model-specific groups in old caches are ignored silently.
      if (/argon/i.test(`${g.short ?? ''} ${g.name ?? ''}`)) continue
      const thirdParty = g.short === '3p' || /claude and gpt/i.test(g.name ?? '')
      if (!(thirdParty || g.short === 'gem' || /gemini/i.test(g.name ?? ''))) continue
      const prefix = thirdParty ? 'Claude and GPT' : 'Gemini'
      add(`${prefix} 5-hour`, g.fiveHour?.usedPercent, g.fiveHour)
      add(`${prefix} weekly`, g.weekly?.usedPercent, g.weekly)
      for (const b of g.buckets ?? []) add(`${prefix} ${b.window === '5h' ? '5-hour' : b.window}`, (1 - b.remaining_fraction) * 100, b)
    }
  }
  return meters.length ? { name, meters } : null
}
export async function jobsText($: EngineInterface, root: string, _now: number): Promise<string> {
  let running = 0, queued = 0, paused = 0, pending = false
  for (const entry of await $.fs.list(joinPath(root, 'jobs')).catch(() => [])) {
    if (entry.kind !== 'dir') continue
    const dir = joinPath(root, 'jobs', entry.name)
    try {
      const meta = JSON.parse(await $.fs.read(joinPath(dir, 'meta.json')))
      if (!['running', 'queued', 'paused'].includes(meta.state) && !meta.reserved) continue
      if (meta.state === 'running' || meta.reserved) running++
      else if (meta.state === 'queued') queued++
      else if (meta.state === 'paused') paused++
      pending ||= ['running', 'paused'].includes(meta.state) && Boolean(meta.pendingApproval || meta.awaitingInput)
    } catch { /* a job may disappear while scanning */ }
  }
  return `jobs ${[running && `${running}\u25b6`, queued && `${queued}\u23f3`, paused && `${paused}\u23f8`, pending && '?'].filter(Boolean).join(' ') || '0'}`
}
function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? (value < 1e11 ? value * 1000 : value) : undefined
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}
/** Whether to ask for a new usage probe: some shown snapshot is old or missing, and none was requested recently. */
export function needsProbe(stamps: (number | undefined)[], now: number, lastProbe: number): boolean {
  if (!stamps.length || now - lastProbe < PROBE_AFTER_MS) return false
  return stamps.some(stamp => stamp === undefined || !Number.isFinite(stamp) || now - stamp >= PROBE_AFTER_MS)
}
let lastProbe = 0
let rerun = false
/** Set when the last shared usage refresh could not run; the band says so instead of showing old numbers silently. */
let refreshFailed = false
export const REFRESH_FAILED = 'refresh failed: run agents-doctor'
export const REFRESH_ERROR = 'refresh error'
export const UPDATE_NOTICE = 'quota-band updated: run /reload-plugins'
/** For tests. */
export const lastRefreshFailed = () => refreshFailed
let refreshingSince = 0
async function refresh($: EngineInterface): Promise<void> {
  // A refresh stuck on a hung process must not freeze the band: abandon it after 3 minutes.
  const started = await $.clock.now()
  if (refreshingSince && started - refreshingSince < 180_000) return
  refreshingSince = started
  try {
    const h = await home($), placements = await layout($), now = await $.clock.now()
    const install = await readInstall($, h)
    const entry = await serverEntry($, h)
    const updateNotice = await readUpdateNotice($, entry)
    const jobsRoot = joinPath((await $.env.get('AGENTS_JOBS_HOME')) || joinPath(h, '.agents-jobs'))
    const providers: Provider[] = []
    const stamps: (number | undefined)[] = []
    const cacheStamps: (number | undefined)[] = []
    for (const name of ['codex', 'agy']) {
      if (placements[`${name}-quota`] !== 'band') continue
      let data: any = null
      try { data = JSON.parse(await $.fs.read(joinPath(jobsRoot, 'cache', `${name}-usage.json`))) } catch { /* no cache yet */ }
      let failedAt: unknown = undefined
      try { failedAt = JSON.parse(await $.fs.read(joinPath(jobsRoot, 'cache', `${name}-usage.failure.json`))).takenAt } catch { /* no failure sidecar */ }
      const cacheStamp = parseTimestamp(data?.takenAt)
      const failStamp = parseTimestamp(failedAt)
      // A newer failed probe counts as a recent attempt: the server backs off, so don't ask again.
      const stamp = cacheStamp !== undefined && failStamp !== undefined
        ? Math.max(cacheStamp, failStamp)
        : cacheStamp ?? failStamp
      stamps.push(stamp)
      cacheStamps.push(cacheStamp)
      // Show the shared cache at any age and mark old snapshots.
      const provider = data ? cacheProvider(name, data, now) : null
      if (!provider) continue
      if (cacheStamp !== undefined) provider.takenAt = cacheStamp
      if (cacheStamp !== undefined && now - cacheStamp > STALE_AFTER_MS) provider.ageMin = Math.round((now - cacheStamp) / 60000)
      providers.push(provider)
    }
    if (refreshFailed && cacheStamps.length > 0 && cacheStamps.every(s => s !== undefined && now - s < STALE_AFTER_MS)) {
      refreshFailed = false
    }
    if (needsProbe(stamps, now, lastProbe)) {
      // The server's machine-wide cache and lock keep several open chats to one probe.
      lastProbe = now
      const nodeBin = await installNodePath($, install)
      void $.process.run([nodeBin, entry, 'usage-refresh'], { timeoutMs: 60_000 }).then(result => {
        refreshFailed = result.exitCode !== 0
        if (refreshingSince) rerun = true
        else void refresh($)
      }).catch(() => {
        refreshFailed = true
        if (refreshingSince) rerun = true
        else void refresh($)
      })
    }
    const jobs = placements.jobs === 'band' ? await jobsText($, jobsRoot, now) : undefined
    const nextState = { providers, takenAt: now, jobs, refreshFailed, updateNotice }
    await update($, quota, () => ({ ...nextState, text: formatBandText(nextState, now) }))
  } catch (error) {
    $.ui.log(`quota-band: refresh failed: ${String(error)}`, { to: 'debug' })
    try {
      await update($, quota, prev => {
        const nextState = {
          providers: prev?.providers ?? [],
          takenAt: prev?.takenAt ?? started,
          jobs: prev?.jobs,
          refreshFailed,
          refreshError: REFRESH_ERROR,
          updateNotice: prev?.updateNotice,
        }
        return { ...nextState, text: formatBandText(nextState, started) }
      })
    } catch { /* keep the loop alive if state update itself fails */ }
  }
  finally {
    if (refreshingSince === started) refreshingSince = 0
    // A probe that finished during this refresh still needs to reach the band.
    if (rerun && !refreshingSince) { rerun = false; void refresh($) }
  }
}
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'quota-band', description: 'Hide or show the quota band' })
    await $.command.register({ name: 'ui-layout', description: 'Show or change status item placement' })
    void refresh($)
    $.clock.every(REFRESH_MS, () => refresh($))
    return next(e)
  })
  on('command.run', { command: 'quota-band' }, async $ => {
    const hidden = !(await read($, isHidden))
    await update($, isHidden, () => hidden)
    if (!hidden) void refresh($)
    return { text: hidden ? 'Quota band hidden.' : 'Quota band shown.' }
  })
  on('command.run', { command: 'ui-layout' }, async ($, e) => {
    try {
      const value = await layout($, true), args = e.args.trim().split(/\s+/).filter(Boolean)
      if (!args.length) return { text: Object.entries(value).map(([item, place]) => `${item.padEnd(16)} ${place}`).join('\n') }
      if (args.length !== 2) return { text: 'Usage: /ui-layout <item> <band|line1|line2|line3|off>' }
      const [item, place] = args as [string, string]
      value[item] = place
      validateLayout(value)
      const h = await home($), config = joinPath(h, '.config/agent-ui')
      const install = await readInstall($, h)
      if (typeof install?.applyScript !== 'string') return { text: 'ui-layout needs a status-line installer that writes ~/.config/agent-ui/install.json with applyScript; edit ~/.config/agent-ui/layout.json directly instead.' }
      await $.fs.write(joinPath(config, 'layout.json'), JSON.stringify(value, null, 2) + '\n')
      const nodeBin = typeof install?.nodePath === 'string' && install.nodePath.trim() ? joinPath(install.nodePath) : 'node'
      const result = await $.process.run([nodeBin, joinPath(install.applyScript)], { timeoutMs: 10000 })
      if (result.exitCode !== 0) return { text: `Layout saved, but applying it failed: ${result.stderr}` }
      void refresh($)
      return { text: `${item}: ${place}` }
    } catch (error) { return { text: `ui-layout: ${String(error)}` } }
  })
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const q: Quota = await read($, quota)
    if (e.props.hasSurvey || q === null || (await read($, isHidden))) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const isHigh = q.providers.some(p => shownMeters(p).some(m => !m.isStale && m.percent >= 80))
    const now = await $.clock.now()
    const text = formatBandText(q, now) || q.text || ''
    if (!text) return next(e)
    return <Box><Text dimColor={!isHigh} color={isHigh ? 'yellow' : undefined}>{text}</Text></Box>
  })
}

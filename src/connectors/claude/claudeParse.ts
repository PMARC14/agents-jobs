import type { JobEvent } from '../../jobs/connector.js';
import { usageWindow, type UsageWindow } from '../../jobs/usage.js';
import { usageLimit } from '../../jobs/usage-reset.js';

export interface RateLimitWindow {
  /** 0 to 1. */
  utilization: number;
  /** Epoch seconds. */
  resetsAt: number;
  status?: string;
}

/** The `rate_limit_info` of a `rate_limit_event`. Windows of interest: `five_hour`, `seven_day`. */
export interface RateLimitInfo {
  status: string;
  /** Epoch seconds. */
  resetsAt?: number;
  unifiedWindows?: Record<string, RateLimitWindow>;
}

export interface ClaudeUsageWindows {
  fiveHour?: UsageWindow;
  weekly?: UsageWindow;
}

const USAGE_LIMIT_TEXT = /usage limit|rate limit|hit your (?:\w+ )?limit/i;

const record = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;

/** Reads `rate_limit_info`, keeping only well-formed windows. `overageStatus` is deliberately ignored. */
function readRateLimitInfo(raw: unknown): RateLimitInfo | undefined {
  const info = record(raw);
  if (!info) return undefined;
  const result: RateLimitInfo = { status: typeof info.status === 'string' ? info.status : '' };
  if (Number.isFinite(info.resetsAt)) result.resetsAt = info.resetsAt;
  const windows = record(info.unifiedWindows);
  if (windows) {
    const kept: Record<string, RateLimitWindow> = {};
    for (const [name, value] of Object.entries(windows)) {
      const window = record(value);
      if (!window || !Number.isFinite(window.utilization) || !Number.isFinite(window.resetsAt))
        continue;
      kept[name] = {
        utilization: window.utilization,
        resetsAt: window.resetsAt,
        ...(typeof window.status === 'string' ? { status: window.status } : {}),
      };
    }
    if (Object.keys(kept).length) result.unifiedWindows = kept;
  }
  return result;
}

/** Only a rejected status (overall or per window) is a limit; warnings just refresh the cache. */
function rejectedLimit(info: RateLimitInfo): { resetAt?: number } | undefined {
  const windows = Object.values(info.unifiedWindows ?? {});
  const rejected = windows.filter(window => window.status === 'rejected');
  if (info.status !== 'rejected' && !rejected.length) return undefined;
  const resets = rejected.length
    ? rejected.map(window => window.resetsAt)
    : info.resetsAt === undefined
      ? []
      : [info.resetsAt];
  return resets.length ? { resetAt: Math.max(...resets) * 1000 } : {};
}

/** `rate_limit_event` and non-init `system` events carry no content, so they must not count as progress. */
export function isClaudeNoise(line: string): boolean {
  if (!line.includes('"type"')) return false;
  try {
    const data = JSON.parse(line);
    return (
      data?.type === 'rate_limit_event' || (data?.type === 'system' && data.subtype !== 'init')
    );
  } catch {
    return false;
  }
}

/** Epoch seconds from the `|<epoch>` suffix older CLI versions put after a limit message. */
function pipedReset(message: string): number | undefined {
  const match = /\|\s*(\d{10})\b/.exec(message);
  return match ? Number(match[1]) * 1000 : undefined;
}

/** A short, anchored limit notice, as opposed to prose that merely mentions limits. */
const LIMIT_NOTICE =
  /^(?:claude(?: ai)?\s+usage limit reached\b[^\n]{0,200}|you(?:'ve| have) hit your (?:\w+ )?limit\b[^\n]{0,200}|(?:[\w-]+ ){0,2}limit reached\b(?:\s*[∙·•|]|\.?\s*(?:resets?|try again)\b|\s*\.?$)[^\n]{0,200})$/i;
// The last alternative covers "5-hour limit reached ∙ resets 3pm": a short label, then a separator, a reset hint or the end.

/** Reset from `usageLimit` text, else the `|<epoch>` suffix, else `resets <clock> (<zone>)` as the CLI prints it. */
// The quota is plan-wide, so the limit never names a model (a model would narrow the pause to that one).
function limitOf(message: string): { resetAt?: number } {
  const { resetAt } = usageLimit(message);
  if (resetAt !== undefined) return { resetAt };
  const piped = pipedReset(message);
  if (piped !== undefined) return { resetAt: piped };
  const when = /\bresets?\s+(?:at\s+)?(.+?)\s*\.?$/im.exec(message)?.[1];
  const seconds = when ? resetSeconds(when, new Date()) : undefined;
  return seconds === undefined ? {} : { resetAt: seconds * 1000 };
}

/**
 * Maps one stream-json line to a job event. `onRateLimit` receives every `rate_limit_event` so the
 * caller can refresh the usage cache; the event itself is only a limit when the status is rejected.
 */
export function parseClaudeLine(
  line: string,
  _stream: 'stdout' | 'stderr',
  onRateLimit?: (info: RateLimitInfo) => void
): JobEvent | null {
  let data: Record<string, any> | undefined;
  try {
    data = record(JSON.parse(line));
  } catch {
    return null;
  }
  if (!data || typeof data.type !== 'string') return null;

  if (data.type === 'system') {
    return data.subtype === 'init' && typeof data.session_id === 'string'
      ? { sessionId: data.session_id }
      : null;
  }

  if (data.type === 'assistant') {
    const content = data.message?.content;
    if (!Array.isArray(content)) return null;
    const text = content
      .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
      .map((block: any) => block.text)
      .join('\n')
      .trim();
    const toolCalls = content
      .filter(
        (block: any) => block?.type === 'tool_use' && typeof block.id === 'string' && block.id
      )
      .map((block: any) => block.id as string);
    if (!text && !toolCalls.length) return null;
    return {
      ...(text ? { reasoning: text } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
    };
  }

  if (data.type === 'user') {
    const content = data.message?.content;
    if (!Array.isArray(content)) return null;
    const toolCalls = content
      .filter(
        (block: any) =>
          block?.type === 'tool_result' &&
          typeof block.tool_use_id === 'string' &&
          block.tool_use_id
      )
      .map((block: any) => block.tool_use_id as string);
    return toolCalls.length ? { toolCalls } : null;
  }

  if (data.type === 'rate_limit_event') {
    const info = readRateLimitInfo(data.rate_limit_info);
    if (!info) return null;
    onRateLimit?.(info);
    const limit = rejectedLimit(info);
    return limit ? { error: 'Claude rate limit reached', usageLimit: limit } : null;
  }

  if (data.type === 'result') {
    if (data.origin?.kind === 'task-notification') return null;
    const text = typeof data.result === 'string' ? data.result : '';
    const sessionId = typeof data.session_id === 'string' ? data.session_id : undefined;
    if (data.is_error === true) {
      const message =
        text || (typeof data.subtype === 'string' ? `claude ${data.subtype}` : 'claude failed');
      return USAGE_LIMIT_TEXT.test(message)
        ? { error: message, usageLimit: limitOf(message) }
        : { error: message };
    }
    // A model answer may discuss rate limits, so a success only counts when the whole text is the CLI's limit notice.
    if (LIMIT_NOTICE.test(text.trim())) return { error: text.trim(), usageLimit: limitOf(text) };
    return { final: text, ...(sessionId ? { sessionId } : {}) };
  }
  return null;
}

/** `utilization` 0 to 1 becomes a whole percent; `resetsAt` stays epoch seconds. */
export function rateLimitToParsed(info: RateLimitInfo, nowMs: number): ClaudeUsageWindows {
  const windowOf = (raw: RateLimitWindow | undefined, minutes: number): UsageWindow | undefined =>
    raw
      ? usageWindow(
          Math.max(0, Math.min(100, Math.round(raw.utilization * 100))),
          raw.resetsAt,
          nowMs,
          minutes
        )
      : undefined;
  const fiveHour = windowOf(info.unifiedWindows?.five_hour, 300);
  const weekly = windowOf(info.unifiedWindows?.seven_day, 10080);
  return { ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) };
}

// ---------------------------------------------------------------------------
// `/usage` text
// ---------------------------------------------------------------------------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const RESET_WHEN =
  /^(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b\s*(?:\(([^)]+)\))?/i;

/** Wall-clock parts of an instant in a time zone (the system zone when `zone` is undefined). */
function zoneParts(
  ms: number,
  zone?: string
): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(ms);
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
  };
}

/** Epoch ms of a wall-clock time in a zone; the offset is looked up at the guess and re-checked once. */
function zonedTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone?: string
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  if (!zone) return new Date(year, month - 1, day, hour, minute).getTime();
  const offsetAt = (instant: number) => {
    const p = zoneParts(instant, zone);
    return (
      Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(instant / 60000) * 60000
    );
  };
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}

/** Parses `Nov 25, 3:09am (Europe/Berlin)` or a bare `3pm (zone)` into epoch seconds. */
function resetSeconds(text: string, now: Date): number | undefined {
  const match = RESET_WHEN.exec(text.trim());
  if (!match) return undefined;
  const [, monthName, dayText, hourText, minuteText, meridiem, zone] = match;
  const hour12 = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  try {
    const current = zoneParts(now.getTime(), zone);
    let result: number;
    if (monthName) {
      const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1;
      const day = Number(dayText);
      if (month < 1 || day < 1 || day > 31) return undefined;
      result = zonedTime(current.year, month, day, hour, minute, zone);
      // A date months behind "now" means the next year (late December reading an early January reset).
      if (result < now.getTime() - 24 * 3600 * 1000)
        result = zonedTime(current.year + 1, month, day, hour, minute, zone);
    } else {
      result = zonedTime(current.year, current.month, current.day, hour, minute, zone);
      if (result < now.getTime())
        result = zonedTime(current.year, current.month, current.day + 1, hour, minute, zone);
    }
    return Number.isFinite(result) ? Math.floor(result / 1000) : undefined;
  } catch {
    return undefined; // Unknown zone name: no reset beats a wrong one.
  }
}

/** Reads the session and weekly lines of the `/usage` text (any segments between "% used" and "resets", such as "12m of 5h", are skipped); a missing or unreadable line is skipped. */
export function parseClaudeUsageText(text: string, now: Date): ClaudeUsageWindows {
  const windowFor = (label: RegExp, minutes: number): UsageWindow | undefined => {
    const match = new RegExp(
      `^\\s*${label.source}:\\s*(\\d+(?:\\.\\d+)?)\\s*%\\s*used\\b[^\\n]*?\\bresets\\s+(.+?)\\s*$`,
      'im'
    ).exec(text);
    if (!match) return undefined;
    const resetsAt = resetSeconds(match[2], now);
    return resetsAt === undefined
      ? undefined
      : usageWindow(Number(match[1]), resetsAt, now.getTime(), minutes);
  };
  const fiveHour = windowFor(/Current session/, 300);
  const weekly = windowFor(/Current week \(all models\)/, 10080);
  return { ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) };
}

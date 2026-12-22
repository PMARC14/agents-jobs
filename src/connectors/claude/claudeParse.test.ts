import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isClaudeNoise,
  parseClaudeLine,
  parseClaudeUsageText,
  rateLimitToParsed,
  type RateLimitInfo,
} from './claudeParse.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../../src/connectors/claude/fixtures/${name}`, import.meta.url), 'utf8');
const turn = fixture('claude-turn.ndjson').trim().split('\n');
const [initLine, assistantLine, allowedLine, resultLine] = turn;
const rejectedLine = fixture('claude-rate-limit-rejected.json').trim();
const warningLine = fixture('claude-rate-limit-warning.json').trim();
const SESSION = '00000000-0000-4000-8000-0000000000c1';
const line = (value: unknown) => JSON.stringify(value);

test('claude parse: init gives the session id', () => {
  assert.deepEqual(parseClaudeLine(initLine, 'stdout'), { sessionId: SESSION });
});

test('claude parse: result success is the final answer with its session', () => {
  assert.deepEqual(parseClaudeLine(resultLine, 'stdout'), { final: 'ok', sessionId: SESSION });
});

test('claude parse: result is_error is an error, not a final', () => {
  const event = parseClaudeLine(
    line({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'tool crashed',
    }),
    'stdout'
  );
  assert.deepEqual(event, { error: 'tool crashed' });
  const empty = parseClaudeLine(
    line({ type: 'result', subtype: 'error_max_turns', is_error: true }),
    'stdout'
  );
  assert.deepEqual(empty, { error: 'claude error_max_turns' });
});

test('claude parse: assistant text is progress; tool_use and tool_result report toolCalls', () => {
  assert.deepEqual(parseClaudeLine(assistantLine, 'stdout'), { reasoning: 'ok' });
  const toolOnly = line({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }],
    },
  });
  assert.deepEqual(parseClaudeLine(toolOnly, 'stdout'), { toolCalls: ['t'] });
  const both = line({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'checking' },
        { type: 'tool_use', id: 't1', name: 'Read', input: {} },
        { type: 'tool_use', id: 't2', name: 'Bash', input: {} },
      ],
    },
  });
  assert.deepEqual(parseClaudeLine(both, 'stdout'), {
    reasoning: 'checking',
    toolCalls: ['t1', 't2'],
  });
  const result = line({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
    },
  });
  assert.deepEqual(parseClaudeLine(result, 'stdout'), { toolCalls: ['t1'] });
});

test('claude parse: unknown JSON and non-JSON give null', () => {
  assert.equal(parseClaudeLine(line({ type: 'stream_event', event: {} }), 'stdout'), null);
  assert.equal(parseClaudeLine(line({ hello: 'world' }), 'stdout'), null);
  assert.equal(parseClaudeLine('not json at all', 'stdout'), null);
  assert.equal(parseClaudeLine('Warning: something on stderr', 'stderr'), null);
  assert.equal(parseClaudeLine('', 'stdout'), null);
});

test('claude parse: an allowed rate limit only reports to the callback', () => {
  const seen: RateLimitInfo[] = [];
  assert.equal(
    parseClaudeLine(allowedLine, 'stdout', info => seen.push(info)),
    null
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].status, 'allowed');
  assert.equal(seen[0].unifiedWindows?.five_hour.utilization, 0.1);
  assert.equal(seen[0].unifiedWindows?.seven_day.resetsAt, 1795626000);
});

test('claude parse: allowed_warning and overageStatus rejected do not pause the connector', () => {
  const seen: RateLimitInfo[] = [];
  const event = parseClaudeLine(warningLine, 'stdout', info => seen.push(info));
  assert.equal(event, null);
  assert.equal(seen[0].status, 'allowed_warning');
  // The live "allowed" sample carries overageStatus "rejected"; that is paid overage, not a limit.
  assert.equal(parseClaudeLine(allowedLine, 'stdout'), null);
  const unknown = line({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'something_new', resetsAt: 1795594200 },
  });
  assert.equal(parseClaudeLine(unknown, 'stdout'), null);
});

test('claude parse: a rejected window sets usageLimit in milliseconds', () => {
  const event = parseClaudeLine(rejectedLine, 'stdout');
  assert.equal(event?.usageLimit?.resetAt, 1795594200000);
  assert.ok(event?.error);
});

test('claude parse: the latest reset among rejected windows wins; allowed windows are ignored', () => {
  const both = line({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'rejected',
      resetsAt: 1795594200,
      unifiedWindows: {
        five_hour: { utilization: 1, resetsAt: 1795594200, status: 'rejected' },
        seven_day: { utilization: 1, resetsAt: 1795626000, status: 'rejected' },
      },
    },
  });
  assert.equal(parseClaudeLine(both, 'stdout')?.usageLimit?.resetAt, 1795626000000);
  const onlyWindow = line({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      unifiedWindows: {
        seven_day: { utilization: 1, resetsAt: 1795626000, status: 'rejected' },
        five_hour: { utilization: 0.1, resetsAt: 1795594200, status: 'allowed' },
      },
    },
  });
  assert.equal(parseClaudeLine(onlyWindow, 'stdout')?.usageLimit?.resetAt, 1795626000000);
});

test('claude parse: top-level rejected without windows uses its own reset, or none', () => {
  const top = line({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', resetsAt: 1795594200 },
  });
  assert.equal(parseClaudeLine(top, 'stdout')?.usageLimit?.resetAt, 1795594200000);
  const bare = line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } });
  assert.deepEqual(parseClaudeLine(bare, 'stdout')?.usageLimit, {});
});

test('claude parse: a malformed rate_limit_event is ignored without calling back', () => {
  let calls = 0;
  assert.equal(
    parseClaudeLine(line({ type: 'rate_limit_event' }), 'stdout', () => calls++),
    null
  );
  assert.equal(calls, 0);
});

test('claude parse: an error result with a usage-limit message sets usageLimit', () => {
  const event = parseClaudeLine(
    line({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'Claude usage limit reached. Your limit will reset in 2 hours.',
    }),
    'stdout'
  );
  assert.ok(event?.error);
  assert.ok(event?.usageLimit);
  assert.ok(Number.isFinite(event?.usageLimit?.resetAt));
  const piped = parseClaudeLine(
    line({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|1795594200' }),
    'stdout'
  );
  assert.equal(piped?.usageLimit?.resetAt, 1795594200000);
  const rate = parseClaudeLine(
    line({ type: 'result', is_error: true, result: 'API Error: rate limit exceeded' }),
    'stdout'
  );
  assert.ok(rate?.usageLimit);
});

test('claude parse: a limit notice delivered as a non-error result is still a limit', () => {
  const piped = parseClaudeLine(
    line({ type: 'result', is_error: false, result: 'Claude AI usage limit reached|1795594200' }),
    'stdout'
  );
  assert.equal(piped?.usageLimit?.resetAt, 1795594200000);
  assert.equal(piped?.final, undefined);
  const hit = parseClaudeLine(
    line({
      type: 'result',
      is_error: false,
      result: "You've hit your limit · resets 3pm (Europe/Berlin)",
    }),
    'stdout'
  );
  assert.ok(Number.isFinite(hit?.usageLimit?.resetAt));
  assert.ok((hit?.usageLimit?.resetAt ?? 0) > Date.now());
  const clock = parseClaudeLine(
    line({
      type: 'result',
      is_error: true,
      result: 'Usage limit reached, resets Nov 25, 3:09am (Europe/Berlin)',
    }),
    'stdout'
  );
  assert.ok(Number.isFinite(clock?.usageLimit?.resetAt));
});

test('claude parse: "hit your session/weekly limit" error results are limits', () => {
  for (const text of [
    "You've hit your session limit · resets 3pm (Europe/Berlin)",
    'You have hit your weekly limit',
  ]) {
    const event = parseClaudeLine(line({ type: 'result', is_error: true, result: text }), 'stdout');
    assert.ok(event?.usageLimit, text);
    assert.equal(event?.final, undefined);
  }
});

test('claude parse: short "limit reached" notices in a non-error result are limits', () => {
  for (const text of [
    '5-hour limit reached ∙ resets 3pm',
    'Weekly limit reached ∙ resets Nov 25, 10am',
    'Session limit reached. Try again later.',
  ]) {
    const event = parseClaudeLine(
      line({ type: 'result', is_error: false, result: text }),
      'stdout'
    );
    assert.ok(event?.usageLimit, text);
    assert.equal(event?.final, undefined, text);
  }
  const dated = parseClaudeLine(
    line({
      type: 'result',
      is_error: false,
      result: 'Weekly limit reached ∙ resets Nov 25, 10am (Europe/Berlin)',
    }),
    'stdout'
  );
  assert.ok(Number.isFinite(dated?.usageLimit?.resetAt));
});

test('claude parse: normal answers that mention "limit reached" stay a final', () => {
  for (const text of [
    'I added the check. When the limit reached 5 items the loop stops.\nThen it resets the counter.',
    'The limit reached the cap. I raised it.',
    'Done. The retry logic handles the case where the rate limit reached zero.',
  ]) {
    const event = parseClaudeLine(
      line({ type: 'result', is_error: false, result: text }),
      'stdout'
    );
    assert.deepEqual(event, { final: text });
  }
});

test('claude parse: a limit never names a model, so the pause stays plan-wide', () => {
  const error = parseClaudeLine(
    line({
      type: 'result',
      is_error: true,
      result: 'Usage limit reached for model claude-opus-5-5, resets 3pm (Europe/Berlin)',
    }),
    'stdout'
  );
  assert.ok(error?.usageLimit);
  assert.equal('model' in (error?.usageLimit ?? {}), false);
  const notice = parseClaudeLine(
    line({
      type: 'result',
      is_error: false,
      result: 'Claude AI usage limit reached for model claude-opus-5-5|1795594200',
    }),
    'stdout'
  );
  assert.equal(notice?.usageLimit?.resetAt, 1795594200000);
  assert.equal('model' in (notice?.usageLimit ?? {}), false);
});

test('claude parse: a successful answer that talks about rate limits is not a limit', () => {
  const event = parseClaudeLine(
    line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Add a rate limit to the API.',
    }),
    'stdout'
  );
  assert.deepEqual(event, { final: 'Add a rate limit to the API.' });
});

test('claude parse: noise is rate limits and non-init system events only', () => {
  assert.equal(isClaudeNoise(allowedLine), true);
  assert.equal(isClaudeNoise(line({ type: 'system', subtype: 'status' })), true);
  assert.equal(isClaudeNoise(line({ type: 'system', subtype: 'hook_started' })), true);
  assert.equal(isClaudeNoise(initLine), false);
  assert.equal(isClaudeNoise(assistantLine), false);
  assert.equal(isClaudeNoise(resultLine), false);
  assert.equal(isClaudeNoise('plain text'), false);
});

test('claude usage text: session and weekly percentages with finite resets', () => {
  const now = new Date('2026-11-24T20:00:00Z');
  const parsed = parseClaudeUsageText(fixture('claude-usage.txt'), now);
  assert.equal(parsed.fiveHour?.usedPercent, 25);
  assert.equal(parsed.weekly?.usedPercent, 60);
  assert.ok(Number.isFinite(parsed.fiveHour?.resetsAt));
  assert.ok(Number.isFinite(parsed.weekly?.resetsAt));
  assert.equal(parsed.fiveHour?.windowMinutes, 300);
  assert.equal(parsed.weekly?.windowMinutes, 10080);
});

test('claude usage text: resets are read in the named zone (UTC)', () => {
  const now = new Date('2026-11-24T20:00:00Z');
  const parsed = parseClaudeUsageText(fixture('claude-usage.txt'), now);
  assert.equal(parsed.fiveHour?.resetAtIso, '2026-11-25T08:09:00.000Z');
  assert.equal(parsed.weekly?.resetAtIso, '2026-11-25T16:59:00.000Z');
});

test('claude usage text: segments between "% used" and "resets" are skipped (Claude Code 2.1.347)', () => {
  const now = new Date('2026-12-15T15:00:00Z');
  const parsed = parseClaudeUsageText(
    [
      'Current session: 17% used · 12m of 5h · resets Dec 15, 3pm (UTC)',
      'Current week (all models): 30% used · day 6 of 7 · resets Dec 16, 12pm (UTC)',
    ].join('\n'),
    now
  );
  assert.equal(parsed.fiveHour?.usedPercent, 17);
  assert.equal(parsed.fiveHour?.resetAtIso, '2026-12-15T15:00:00.000Z');
  assert.equal(parsed.weekly?.usedPercent, 30);
  assert.equal(parsed.weekly?.resetAtIso, '2026-12-16T12:00:00.000Z');
});

test('claude usage text: DST offsets, year rollover and same-day times', () => {
  const summer = parseClaudeUsageText(
    'Current session: 5% used · resets Jul 4, 11pm (Europe/Berlin)',
    new Date('2026-07-04T12:00:00Z')
  );
  assert.equal(summer.fiveHour?.resetAtIso, '2026-07-04T21:00:00.000Z'); // CEST = UTC+2
  const spring = parseClaudeUsageText(
    'Current session: 5% used · resets Mar 29, 4am (Europe/Berlin)',
    new Date('2026-03-28T12:00:00Z')
  );
  assert.equal(spring.fiveHour?.resetAtIso, '2026-03-29T02:00:00.000Z'); // after the 02:00 CET to 03:00 CEST jump
  const winter = parseClaudeUsageText(
    'Current session: 5% used · resets Mar 28, 11pm (Europe/Berlin)',
    new Date('2026-03-28T12:00:00Z')
  );
  assert.equal(winter.fiveHour?.resetAtIso, '2026-03-28T22:00:00.000Z'); // CET = UTC+1
  const rollover = parseClaudeUsageText(
    'Current session: 5% used · resets Jan 2, 1am (UTC)',
    new Date('2026-12-31T22:00:00Z')
  );
  assert.equal(rollover.fiveHour?.resetAtIso, '2027-01-02T01:00:00.000Z');
  const sameDay = parseClaudeUsageText(
    'Current session: 5% used · resets 3pm (Europe/Berlin)',
    new Date('2026-11-24T10:00:00Z')
  );
  assert.equal(sameDay.fiveHour?.resetAtIso, '2026-11-24T14:00:00.000Z');
});

test('claude usage text: only the session line still parses the session and does not throw', () => {
  const parsed = parseClaudeUsageText(
    fixture('claude-usage-session-only.txt'),
    new Date('2026-11-24T20:00:00Z')
  );
  assert.equal(parsed.fiveHour?.usedPercent, 25);
  assert.equal(parsed.weekly, undefined);
});

test('claude usage text: unreadable text, an unknown zone or a bad time yields no window', () => {
  const now = new Date('2026-11-24T20:00:00Z');
  assert.deepEqual(parseClaudeUsageText('', now), {});
  assert.deepEqual(parseClaudeUsageText('Error: not signed in', now), {});
  assert.deepEqual(
    parseClaudeUsageText('Current session: 5% used · resets Nov 25, 3am (Mars/Base)', now),
    {}
  );
  assert.deepEqual(parseClaudeUsageText('Current session: 5% used · resets sometime', now), {});
});

test('claude rate limit to parsed: utilization becomes a whole percent', () => {
  const info: RateLimitInfo = {
    status: 'allowed',
    unifiedWindows: {
      five_hour: { utilization: 0.1, resetsAt: 1795594200 },
      seven_day: { utilization: 0.6, resetsAt: 1795626000 },
    },
  };
  const parsed = rateLimitToParsed(info, 1795590000000);
  assert.equal(parsed.fiveHour?.usedPercent, 10);
  assert.equal(parsed.weekly?.usedPercent, 60);
  assert.equal(parsed.fiveHour?.resetsAt, 1795594200);
  assert.equal(parsed.fiveHour?.resetAtIso, '2026-11-25T08:10:00.000Z');
  assert.deepEqual(rateLimitToParsed({ status: 'allowed' }, 0), {});
  const rounded = rateLimitToParsed(
    { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.286, resetsAt: 1 } } },
    0
  );
  assert.equal(rounded.fiveHour?.usedPercent, 29);
});

test('parseClaudeLine ignores a task-notification result but keeps the session id from init', () => {
  const lines = readFileSync(
    new URL(
      '../../../src/connectors/claude/fixtures/claude-resume-notification.ndjson',
      import.meta.url
    ),
    'utf8'
  )
    .trim()
    .split('\n');
  assert.equal(parseClaudeLine(lines[2], 'stdout'), null);
  assert.deepEqual(parseClaudeLine(lines[1], 'stdout'), { sessionId: 'sess-1' });
  assert.ok(lines.every(line => parseClaudeLine(line, 'stdout')?.final === undefined));
});

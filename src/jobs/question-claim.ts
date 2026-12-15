import { readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readDecision } from './question-decision.js';
import { type MutexHandle, tryAcquireMutex, tryAcquireMutexSync } from './lock.js';

interface Claim {
  owner: string;
  id: string;
  ts: number;
  timeoutMs: number;
}

const activeClaims = new Map<string, { id: string; mutex: MutexHandle }>();
const pendingReleases = new Map<string, Promise<void>>();

function trackRelease(dir: string, mutex: MutexHandle): Promise<void> {
  const promise = mutex.release().finally(() => {
    if (pendingReleases.get(dir) === promise) pendingReleases.delete(dir);
  });
  pendingReleases.set(dir, promise);
  return promise;
}

/** Returns true when our locally held claim has expired or been unlinked/corrupted past the fallback window. */
function isLocalClaimExpired(path: string): boolean {
  try {
    const raw = readFileSync(path, 'utf8');
    const old = (() => {
      try {
        return JSON.parse(raw) as Partial<Claim> | null;
      } catch {
        return null;
      }
    })();
    if (old && typeof old === 'object' && Number.isFinite(old.ts) && Number.isFinite(old.timeoutMs))
      return Date.now() >= old.ts! + old.timeoutMs!;
    return Date.now() - statSync(path).mtimeMs >= 30 * 60 * 1000;
  } catch (error) {
    try {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
        Date.now() - statSync(path).mtimeMs < 30 * 60 * 1000
      )
        return false;
    } catch {
      return false;
    }
    return true;
  }
}

/** Publish a complete claim while holding its mutex; a file without a mutex holder is stale. */
export function claimQuestion(dir: string, claim: Claim): boolean {
  const path = join(dir, 'question.lock');
  const active = activeClaims.get(dir);
  // A local timeout may replace our own holder by reusing its live mutex handle (never closing
  // and racing a synchronous re-bind). Foreign holders must release their mutex themselves.
  if (active) {
    if (!isLocalClaimExpired(path)) return false;
    try {
      writeFileSync(path, JSON.stringify(claim), { mode: 0o600 });
      activeClaims.set(dir, { id: claim.id, mutex: active.mutex });
      return true;
    } catch {
      void trackRelease(dir, active.mutex);
      activeClaims.delete(dir);
      return false;
    }
  }

  // Try the OS mutex before trusting any file timestamp: a dead bridge can leave an unexpired claim.
  const mutex = tryAcquireMutexSync(path, dir);
  if (!mutex) return false;

  try {
    writeFileSync(path, JSON.stringify(claim), { mode: 0o600 });
    activeClaims.set(dir, { id: claim.id, mutex });
    return true;
  } catch {
    void trackRelease(dir, mutex);
    return false;
  }
}

/**
 * Async form for callers that can await: waits for any in-flight local release and cleans up
 * stale macOS `.sock` files via `tryAcquireMutex`.
 */
export async function claimQuestionAsync(dir: string, claim: Claim): Promise<boolean> {
  const path = join(dir, 'question.lock');
  const pending = pendingReleases.get(dir);
  if (pending) await pending;

  const active = activeClaims.get(dir);
  if (active) {
    if (!isLocalClaimExpired(path)) return false;
    try {
      writeFileSync(path, JSON.stringify(claim), { mode: 0o600 });
      activeClaims.set(dir, { id: claim.id, mutex: active.mutex });
      return true;
    } catch {
      activeClaims.delete(dir);
      await trackRelease(dir, active.mutex);
      return false;
    }
  }

  const mutex = await tryAcquireMutex(path, dir);
  if (!mutex) return false;

  try {
    writeFileSync(path, JSON.stringify(claim), { mode: 0o600 });
    activeClaims.set(dir, { id: claim.id, mutex });
    return true;
  } catch {
    await trackRelease(dir, mutex);
    return false;
  }
}

const LOCK_BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function releaseLocalHandle(dir: string, id: string): MutexHandle | undefined {
  const active = activeClaims.get(dir);
  if (!active || active.id !== id) return undefined;
  activeClaims.delete(dir);
  return active.mutex;
}

function tryUnlinkClaim(
  path: string,
  id: string,
  held: boolean
): 'removed' | 'absent' | 'foreign' | 'retry' {
  try {
    if (JSON.parse(readFileSync(path, 'utf8')).id !== id) return 'foreign';
    unlinkSync(path);
    return 'removed';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'ENOENT') return 'absent';
    if (LOCK_BUSY_CODES.has(code)) return 'retry';
    if (held) {
      try {
        unlinkSync(path);
        return 'removed';
      } catch (unlinkError) {
        const unlinkCode = (unlinkError as NodeJS.ErrnoException).code ?? '';
        if (unlinkCode === 'ENOENT') return 'absent';
        if (LOCK_BUSY_CODES.has(unlinkCode)) return 'retry';
      }
    }
    return 'foreign';
  }
}

/**
 * Releases the claim only if it is still ours. Always frees a locally held handle for `id`, even
 * when `question.lock` is unreadable, and retries transient removal errors.
 */
export function releaseQuestion(
  dir: string,
  id: string,
  pauseMs: (ms: number) => void = ms =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
): boolean {
  const path = join(dir, 'question.lock');
  const held = activeClaims.get(dir)?.id === id;
  let removed = false;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const step = tryUnlinkClaim(path, id, held);
      if (step === 'removed') {
        removed = true;
        break;
      }
      if (step !== 'retry') break;
      if (attempt < 4) pauseMs(50 * (attempt + 1));
    }
  } finally {
    const mutex = releaseLocalHandle(dir, id);
    if (mutex) void trackRelease(dir, mutex);
  }
  return held || removed;
}

/** Async release that awaits OS mutex teardown so an immediate follow-up claim cannot race EADDRINUSE. */
export async function releaseQuestionAsync(
  dir: string,
  id: string,
  sleepMs: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))
): Promise<boolean> {
  const path = join(dir, 'question.lock');
  const held = activeClaims.get(dir)?.id === id;
  let removed = false;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const step = tryUnlinkClaim(path, id, held);
      if (step === 'removed') {
        removed = true;
        break;
      }
      if (step !== 'retry') break;
      if (attempt < 4) await sleepMs(50 * (attempt + 1));
    }
  } finally {
    const mutex = releaseLocalHandle(dir, id);
    if (mutex) await trackRelease(dir, mutex);
  }
  return held || removed;
}

/** Errors worth retrying on the next poll tick (Windows scanners/indexers briefly hold files). */
export const TRANSIENT_FS_CODES = ['ENOENT', 'EBUSY', 'EPERM', 'EACCES'];

/**
 * The answer text if `answer-<qid>.json` exists and is readable, undefined if it is absent or
 * momentarily busy (retry next tick). Any other failure, including a malformed answer, throws.
 */
export function readAnswerFile(
  path: string,
  io: { stat: (p: string) => { isFile(): boolean }; read: (p: string) => string } = {
    stat: statSync,
    read: p => readFileSync(p, 'utf8'),
  }
): string | undefined {
  try {
    const qid = /^answer-([a-zA-Z0-9-]+)\.json$/.exec(basename(path))?.[1];
    const decision = qid ? readDecision(dirname(path), qid) : undefined;
    if (decision) return decision.kind === 'answer' ? decision.answer : undefined;
    if (!io.stat(path).isFile()) return undefined;
    const answer = JSON.parse(io.read(path));
    if (typeof answer.answer !== 'string') throw new Error('answer field must be a string');
    return answer.answer;
  } catch (error) {
    if (TRANSIENT_FS_CODES.includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

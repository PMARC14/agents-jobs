import { randomUUID } from 'node:crypto';
import type { JobMeta } from './connector.js';
import type { JobsConfig } from './config.js';
import { JobError } from './errors.js';
import { withLock } from './lock.js';
import {
  PROMPT_LIMIT,
  PrError,
  fetchPrSnapshot,
  ghRunner,
  markPrInFlight,
  newPrRecord,
  normalizeRounds,
  parsePrUrl,
  persistPrScan,
  planFeedbackPrompt,
  prTestHooks,
  readPrRecord,
  resolvePrInFlight,
  resolvePrInFlightInMemory,
  selectFeedback,
  snapshotVisibleKeys,
  type GhRunner,
  type PrCheck,
  type PrInFlightOutcome,
  type PrRecord,
  type PrRef,
  type PrSnapshot,
} from './pr.js';
import {
  isDirectory,
  presetView,
  type FollowUpOptions,
  type JobScheduler,
  type StartOptions,
} from './scheduler.js';
import { terminal, type JobStore } from './store.js';

export interface PrFeedbackOptions {
  jobId: string;
  pr: string;
  dryRun?: boolean;
  maxRounds?: number;
  gh?: GhRunner;
}

interface PrFeedbackCallbacks {
  initialize: () => Promise<void>;
  start: (
    options: StartOptions,
    followUpOf?: string,
    internal?: FollowUpOptions
  ) => ReturnType<JobScheduler['enqueue']>;
}

type PrFeedbackScheduler = Pick<
  JobScheduler,
  'quotaPaused' | 'liveSessionContinuation' | 'pendingSibling' | 'activeQuotaPause'
>;

export class PrFeedbackService {
  constructor(
    private readonly config: JobsConfig,
    private readonly store: JobStore,
    private readonly scheduler: PrFeedbackScheduler,
    private readonly callbacks: PrFeedbackCallbacks
  ) {}

  /**
   * Read new GitHub PR feedback through `gh` and resume the stopped worker once per call
   * (at-least-once: batches commit only on observed child completion, otherwise re-send).
   */
  async run(options: PrFeedbackOptions) {
    await this.callbacks.initialize();
    const allowedHosts = this.config.prFeedback?.hosts;
    let ref: PrRef;
    try {
      ref = parsePrUrl(options.pr, allowedHosts);
    } catch (error) {
      if (error instanceof PrError) throw new JobError('invalid_arguments', error.message);
      throw error;
    }
    const home = this.config.home;
    const maxRounds = normalizeRounds(options.maxRounds ?? this.config.prFeedback?.maxRounds);
    const feedbackOpts = {
      associations: this.config.prFeedback?.associations,
      includeAuthor: this.config.prFeedback?.includeAuthor,
    };
    const mismatchWarning = (stored: PrRecord | undefined, effectiveId: string) =>
      stored && effectiveId !== options.jobId
        ? `PR record tracks ${effectiveId}, not ${options.jobId}; using ${effectiveId}`
        : undefined;
    const compactChecks = (checks: PrCheck[]) =>
      checks.slice(0, 20).map(({ name, url, conclusion }) => ({ name, url, conclusion }));
    const worktreeOk = (job: JobMeta) =>
      !job.worktree || (!job.worktree.removed && isDirectory(job.worktree.path));
    const hasActiveInput = (job: JobMeta) => {
      const expired = job.state === 'paused' && job.reason === 'question_expired';
      return (!!job.awaitingInput && !expired) || !!job.pendingApproval;
    };
    const isResumableJob = (job: JobMeta | undefined): job is JobMeta =>
      !!job &&
      job.state !== 'queued' &&
      job.state !== 'running' &&
      !job.reserved &&
      job.reason !== 'superseded' &&
      !!job.sessionId &&
      worktreeOk(job) &&
      !hasActiveInput(job);
    const sessionsOf = (job: JobMeta) =>
      [job.sessionId, job.resumeSession].filter((s): s is string => !!s);
    const withAnchorIdentity = (rec: PrRecord, job: JobMeta): PrRecord => {
      const anchorSession = job.sessionId ?? job.resumeSession ?? rec.anchorSession;
      return {
        ...rec,
        anchorConnector: job.connector,
        ...(anchorSession ? { anchorSession } : {}),
      };
    };
    const tryReanchor = (stored: PrRecord | undefined, record: PrRecord): PrRecord => {
      if (!stored || record.anchorJobId === options.jobId) return record;
      const jobs = this.store.list();
      const anchor = jobs.find(j => j.id === record.anchorJobId);
      const caller = jobs.find(j => j.id === options.jobId);
      if (!caller || !isResumableJob(caller)) return record;
      const expectedConnector = record.anchorConnector ?? anchor?.connector;
      if (!expectedConnector || caller.connector !== expectedConnector) return record;
      const expectedSessions = [
        ...(record.anchorSession ? [record.anchorSession] : []),
        ...(anchor ? sessionsOf(anchor) : []),
      ];
      if (!sessionsOf(caller).some(s => expectedSessions.includes(s))) return record;
      // Move forward, or replace a missing/superseded/unusable anchor; an older ancestor still warns.
      if (anchor && isResumableJob(anchor) && caller.createdAt < anchor.createdAt) return record;
      return withAnchorIdentity({ ...record, anchorJobId: caller.id }, caller);
    };
    const assertNotSuperseded = (job: JobMeta) => {
      if (job.reason !== 'superseded') return;
      const jobs = this.store.list();
      let repId = job.supersededBy;
      let rep = repId ? jobs.find(j => j.id === repId) : undefined;
      const seen = new Set([job.id]);
      while (
        rep &&
        rep.reason === 'superseded' &&
        rep.supersededBy &&
        !seen.has(rep.supersededBy)
      ) {
        seen.add(rep.id);
        repId = rep.supersededBy;
        rep = jobs.find(j => j.id === repId);
      }
      const repUnusable =
        !rep ||
        rep.reason === 'superseded' ||
        (!rep.reserved &&
          (terminal(rep) || (rep.state === 'paused' && !this.scheduler.quotaPaused(rep))) &&
          !rep.sessionId);
      if (repId && repUnusable) {
        throw new JobError(
          'no_session',
          `Job ${job.id} was superseded by ${repId}, which has no resumable session; use agent_retry or launch with handoffFrom instead`
        );
      }
      throw new JobError(
        'not_resumable',
        repId
          ? `Job ${job.id} was superseded by ${repId}; call agent_pr_feedback with ${repId} instead`
          : `Job ${job.id} was superseded; call agent_pr_feedback with its replacement job instead`
      );
    };
    const prBusyJob = (job: JobMeta): JobMeta | undefined => {
      if (job.state === 'queued' || job.state === 'running' || job.reserved) return job;
      const live = this.scheduler.liveSessionContinuation(job);
      if (live) return live;
      if (this.scheduler.quotaPaused(job) && !job.sessionId) return job;
      return this.scheduler.pendingSibling(job);
    };
    const noSessionError = (id: string) =>
      new JobError(
        'no_session',
        `Job ${id} has no sessionId to resume; use agent_retry or launch with handoffFrom instead`
      );
    const assertWorktreeAvailable = (job: JobMeta) => {
      if (!worktreeOk(job)) {
        throw new Error(
          `Job ${job.id}'s worktree (${job.worktree!.path}) is no longer available; refusing to resume in the main checkout. Launch a replacement job with handoffFrom or a fresh worktree instead.`
        );
      }
    };
    const assertResumable = (job: JobMeta) => {
      assertNotSuperseded(job);
      assertWorktreeAvailable(job);
      if (hasActiveInput(job)) {
        throw new Error(
          `Job needs input; use agent_answer (qid ${job.awaitingInput?.qid ?? job.pendingApproval!.id})`
        );
      }
      if (!job.sessionId && !(this.scheduler.quotaPaused(job) && job.resumeSession))
        throw noSessionError(job.id);
    };
    const quotaPauseFor = (job: Pick<JobMeta, 'connector' | 'model'>) =>
      this.scheduler.activeQuotaPause({
        connector: job.connector,
        model: job.model ?? this.config.connectors[job.connector]?.defaultModel ?? undefined,
      });
    const inspectInFlight = (record: PrRecord): { busy: JobMeta } | PrInFlightOutcome => {
      const jobs = this.store.list();
      const childId = record.inFlight!.childId;
      // A live retry/handoff/follow-up spawned from the in-flight child blocks a re-send, even if
      // retention has already removed the child. A paused job whose pause was cleared never resumes.
      const continuation = jobs.find(
        other =>
          other.id !== childId &&
          (other.reserved ||
            (!terminal(other) && !(other.state === 'paused' && other.pauseCleared))) &&
          [other.requeuedFrom, other.handoffFrom, other.followUpOf].includes(childId)
      );
      const child = jobs.find(job => job.id === childId);
      if (!child) return continuation ? { busy: continuation } : { commit: false };
      if (child.followUpOf !== record.anchorJobId) {
        throw new PrError(
          'corrupt_record',
          `PR feedback record for ${record.url} names in-flight job ${child.id} whose followUpOf (${child.followUpOf ?? 'none'}) does not match ${record.anchorJobId}; inspect or remove the PR record before retrying`
        );
      }
      if (
        child.state === 'queued' ||
        child.state === 'running' ||
        (child.state === 'paused' && !child.pauseCleared) ||
        child.reserved
      ) {
        return { busy: child };
      }
      if (child.state === 'completed') {
        return {
          commit: true,
          childId: child.id,
          anchorConnector: child.connector,
          anchorSession: child.sessionId ?? child.resumeSession,
        };
      }
      // On discard, avoid overlapping a live continuation spawned from the discarded child.
      if (continuation) return { busy: continuation };
      const usable = !!child.sessionId && child.reason !== 'superseded' && worktreeOk(child);
      return {
        commit: false,
        ...(usable
          ? {
              nextAnchorId: child.id,
              anchorConnector: child.connector,
              anchorSession: child.sessionId,
            }
          : {}),
      };
    };

    const resolveInFlight = async (): Promise<
      | { kind: 'busy'; jobId: string; rounds: number }
      | { kind: 'dry_record'; record: PrRecord }
      | undefined
    > => {
      const initial = readPrRecord(home, ref.url, allowedHosts);
      if (!initial?.inFlight) return undefined;
      if (options.dryRun) {
        const res = inspectInFlight(initial);
        if ('busy' in res) return { kind: 'busy', jobId: res.busy.id, rounds: initial.rounds };
        return { kind: 'dry_record', record: resolvePrInFlightInMemory(initial, res) };
      }
      return withLock(home, () => {
        const stored = readPrRecord(home, ref.url, allowedHosts);
        if (!stored?.inFlight) return undefined;
        const res = inspectInFlight(stored);
        if ('busy' in res)
          return { kind: 'busy' as const, jobId: res.busy.id, rounds: stored.rounds };
        resolvePrInFlight(home, stored, res);
        return undefined;
      });
    };

    class PrStaleSignal extends Error {}
    class PrBusySignal extends Error {
      constructor(readonly activeJobId: string) {
        super('busy');
      }
    }
    class PrCapSignal extends Error {
      constructor(readonly rounds: number) {
        super('cap_reached');
      }
    }
    class PrQuotaPausedSignal extends Error {
      constructor(readonly resetAt?: number) {
        super('quota_paused');
      }
    }

    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const resolved = await resolveInFlight();
      if (resolved?.kind === 'busy') {
        return {
          state: 'busy' as const,
          url: ref.url,
          jobId: resolved.jobId,
          rounds: resolved.rounds,
          maxRounds,
        };
      }

      let stored: PrRecord | undefined;
      let record: PrRecord;
      let observedRevision: number;
      if (resolved?.kind === 'dry_record') {
        stored = resolved.record;
        record = resolved.record;
        observedRevision = resolved.record.revision;
      } else {
        stored = readPrRecord(home, ref.url, allowedHosts);
        if (stored?.inFlight) continue;
        observedRevision = stored ? stored.revision : -1;
        record = stored ?? newPrRecord(ref.url, options.jobId, allowedHosts);
      }
      record = tryReanchor(stored, record);
      const targetId = record.anchorJobId;
      const warning = mismatchWarning(stored, targetId);

      if (record.rounds >= maxRounds) {
        return {
          state: 'cap_reached' as const,
          url: ref.url,
          jobId: targetId,
          rounds: record.rounds,
          maxRounds,
          ...(warning ? { warning } : {}),
        };
      }
      const target = this.store.get(targetId);
      assertNotSuperseded(target);
      const active = prBusyJob(target);
      if (active) {
        return {
          state: 'busy' as const,
          url: ref.url,
          jobId: active.id,
          rounds: record.rounds,
          maxRounds,
          ...(warning ? { warning } : {}),
        };
      }
      if (!options.dryRun) {
        const pause = quotaPauseFor(target);
        if (pause) {
          return {
            state: 'quota_paused' as const,
            url: ref.url,
            jobId: targetId,
            rounds: record.rounds,
            maxRounds,
            ...(pause.resetAt ? { resetAt: pause.resetAt } : {}),
            ...(warning ? { warning } : {}),
          };
        }
      }
      assertWorktreeAvailable(target);

      let snapshot: PrSnapshot;
      try {
        snapshot = await fetchPrSnapshot(ref.url, options.gh ?? ghRunner(), { allowedHosts });
      } catch (error) {
        if (error instanceof PrError && error.code === 'too_large') {
          return {
            state: 'too_large' as const,
            url: ref.url,
            jobId: targetId,
            rounds: record.rounds,
            maxRounds,
            message: error.message,
            ...(warning ? { warning } : {}),
          };
        }
        if (error instanceof PrError && error.code === 'gh_unavailable')
          throw new JobError('gh_unavailable', error.message);
        if (error instanceof PrError && error.code === 'bad_url')
          throw new JobError('invalid_arguments', error.message);
        throw error;
      }
      await prTestHooks.afterFetch?.(snapshot);

      const visibleKeys = snapshotVisibleKeys(snapshot);
      const feedback = selectFeedback(snapshot, record, feedbackOpts);
      const allowCommits = !target.worktree || !!target.commits;

      if (options.dryRun) {
        if (feedback.empty) {
          return {
            state: 'clean' as const,
            url: ref.url,
            jobId: targetId,
            checks: compactChecks(snapshot.checks),
            ...(snapshot.checks.length > 20 ? { checkCount: snapshot.checks.length } : {}),
            rounds: record.rounds,
            maxRounds,
            dropped: feedback.dropped,
            ...(warning ? { warning } : {}),
          };
        }
        const preview = planFeedbackPrompt(feedback, ref.url, { allowCommits });
        return {
          state: 'dry_run' as const,
          url: ref.url,
          jobId: targetId,
          rounds: record.rounds,
          maxRounds,
          reviews: preview.delivered.reviews.length,
          comments: preview.delivered.comments.length,
          checks: compactChecks(preview.delivered.checks),
          ...(preview.delivered.checks.length > 20
            ? { checkCount: preview.delivered.checks.length }
            : {}),
          dropped: feedback.dropped,
          ...(preview.omittedCount > 0 ? { truncated: true, omitted: preview.omittedCount } : {}),
          prompt: preview.prompt,
          ...(warning ? { warning } : {}),
        };
      }

      if (feedback.empty) {
        type ScanOutcome =
          | { kind: 'stale' }
          | { kind: 'busy'; jobId: string; rounds: number }
          | { kind: 'quota_paused'; jobId: string; rounds: number; resetAt?: number }
          | { kind: 'persisted'; record: PrRecord };
        const scanOutcome: ScanOutcome = await withLock(home, () => {
          const fresh = readPrRecord(home, ref.url, allowedHosts);
          if (fresh?.inFlight || (fresh ? fresh.revision : -1) !== observedRevision)
            return { kind: 'stale' };
          const baseRec = fresh
            ? tryReanchor(fresh, fresh)
            : newPrRecord(ref.url, options.jobId, allowedHosts);
          const scanTarget = this.store.get(baseRec.anchorJobId);
          assertNotSuperseded(scanTarget);
          const busy = prBusyJob(scanTarget);
          if (busy) return { kind: 'busy', jobId: busy.id, rounds: baseRec.rounds };
          const pause = quotaPauseFor(scanTarget);
          if (pause)
            return {
              kind: 'quota_paused',
              jobId: scanTarget.id,
              rounds: baseRec.rounds,
              resetAt: pause.resetAt,
            };
          if (!fresh) assertResumable(scanTarget);
          return {
            kind: 'persisted',
            record: persistPrScan(
              home,
              withAnchorIdentity(baseRec, scanTarget),
              visibleKeys,
              snapshot.headSha
            ),
          };
        });
        if (scanOutcome.kind === 'stale') continue;
        if (scanOutcome.kind === 'quota_paused') {
          return {
            state: 'quota_paused' as const,
            url: ref.url,
            jobId: scanOutcome.jobId,
            rounds: scanOutcome.rounds,
            maxRounds,
            ...(scanOutcome.resetAt ? { resetAt: scanOutcome.resetAt } : {}),
            ...(warning ? { warning } : {}),
          };
        }
        if (scanOutcome.kind === 'busy') {
          return {
            state: 'busy' as const,
            url: ref.url,
            jobId: scanOutcome.jobId,
            rounds: scanOutcome.rounds,
            maxRounds,
            ...(warning ? { warning } : {}),
          };
        }
        return {
          state: 'clean' as const,
          url: ref.url,
          jobId: scanOutcome.record.anchorJobId,
          checks: compactChecks(snapshot.checks),
          ...(snapshot.checks.length > 20 ? { checkCount: snapshot.checks.length } : {}),
          rounds: scanOutcome.record.rounds,
          maxRounds,
          dropped: feedback.dropped,
          ...(warning ? { warning } : {}),
        };
      }

      const plan = planFeedbackPrompt(feedback, ref.url, {
        allowCommits,
        ...(prTestHooks.promptLimit !== undefined ? { limit: prTestHooks.promptLimit } : {}),
      });
      const deliveredCount =
        plan.delivered.reviews.length +
        plan.delivered.comments.length +
        plan.delivered.checks.length;
      if (deliveredCount === 0) {
        throw new Error(
          `PR feedback for ${ref.url} could not fit any item within the ${PROMPT_LIMIT}-character prompt limit; refusing to resume with zero delivered feedback`
        );
      }

      const opId = randomUUID();
      let priorRecord: PrRecord = record;
      let lockWarning = warning;

      let resumed: Awaited<ReturnType<PrFeedbackCallbacks['start']>>;
      try {
        resumed = await this.callbacks.start({ prompt: plan.prompt, cwd: target.cwd }, targetId, {
          beforeFollowUpCheck: original => {
            const fresh = readPrRecord(home, ref.url, allowedHosts);
            if (fresh?.inFlight || (fresh ? fresh.revision : -1) !== observedRevision)
              throw new PrStaleSignal();
            const currentRec = fresh
              ? tryReanchor(fresh, fresh)
              : newPrRecord(ref.url, options.jobId, allowedHosts);
            if (currentRec.anchorJobId !== targetId) throw new PrStaleSignal();
            lockWarning = mismatchWarning(fresh, currentRec.anchorJobId);
            if (currentRec.rounds >= maxRounds) throw new PrCapSignal(currentRec.rounds);
            assertNotSuperseded(original);
            const live = prBusyJob(original);
            if (live) throw new PrBusySignal(live.id);
            assertResumable(original);
            priorRecord = withAnchorIdentity(currentRec, original);
          },
          beforeFollowUpCreate: (_newJobId, _original, meta) => {
            const pause = this.scheduler.activeQuotaPause(meta);
            if (pause) throw new PrQuotaPausedSignal(pause.resetAt);
          },
          afterFollowUpCreate: newJobId => {
            markPrInFlight(
              home,
              priorRecord,
              plan.deliveredEntries,
              newJobId,
              opId,
              visibleKeys,
              snapshot.headSha
            );
          },
        });
      } catch (error) {
        if (error instanceof PrStaleSignal) continue;
        if (error instanceof PrQuotaPausedSignal) {
          return {
            state: 'quota_paused' as const,
            url: ref.url,
            jobId: targetId,
            rounds: record.rounds,
            maxRounds,
            ...(error.resetAt ? { resetAt: error.resetAt } : {}),
            ...(lockWarning ? { warning: lockWarning } : {}),
          };
        }
        if (error instanceof PrBusySignal) {
          return {
            state: 'busy' as const,
            url: ref.url,
            jobId: error.activeJobId,
            rounds: record.rounds,
            maxRounds,
            ...(lockWarning ? { warning: lockWarning } : {}),
          };
        }
        if (error instanceof PrCapSignal) {
          return {
            state: 'cap_reached' as const,
            url: ref.url,
            jobId: targetId,
            rounds: error.rounds,
            maxRounds,
            ...(lockWarning ? { warning: lockWarning } : {}),
          };
        }
        if (error instanceof JobError && error.reason === 'no_session')
          throw noSessionError(targetId);
        throw error;
      }

      const launchWarning =
        'warning' in resumed && typeof resumed.warning === 'string' ? resumed.warning : undefined;
      return {
        state: 'resumed' as const,
        url: ref.url,
        jobId: resumed.jobId,
        followUpOf: targetId,
        ...presetView(this.store.get(resumed.jobId)),
        rounds: priorRecord.rounds,
        maxRounds,
        reviews: plan.delivered.reviews.length,
        comments: plan.delivered.comments.length,
        checks: compactChecks(plan.delivered.checks),
        ...(plan.delivered.checks.length > 20 ? { checkCount: plan.delivered.checks.length } : {}),
        dropped: feedback.dropped,
        ...(plan.omittedCount > 0 ? { truncated: true, omitted: plan.omittedCount } : {}),
        ...(launchWarning ? { launchWarning } : {}),
        ...(lockWarning ? { warning: lockWarning } : {}),
      };
    }

    throw new Error(
      `PR feedback for ${ref.url} conflicted with concurrent updates ${MAX_ATTEMPTS} times; retry the call`
    );
  }
}

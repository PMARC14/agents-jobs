# Argon Independent Review (2026-11-15)

Independent code review of `agents-jobs` at `HEAD` `a4e98392f07db70fbb025d7df6c3ef83f8cfd6f4` (`e8c2d8c..HEAD` and recent fix range `2cb1590..a2ff9d5`). Five confirmed defects remain (`0 P0`, `2 P1`, `3 P2`, `0 P3`) across `agent_message` expiry synchronization, `agent-bridge` deadline handling, live `bridgeSampler` fallback when `question-expired.json` fails to write, quota-pause queue promotion, and process-tree termination cleanup.

| Field | Value |
| --- | --- |
| Reviewed `HEAD` | `a4e98392f07db70fbb025d7df6c3ef83f8cfd6f4` |
| Diff ranges inspected | `e8c2d8c..a4e9839` (`src`, `tests`), `2cb1590..a2ff9d5` (`src`) |
| Requested model / effort | `gemini-4-argon` / `high` |
| Verified runtime metadata | `"model":"gemini-4-argon-high"` / `Gemini 4 Argon (High)` (`transcript.jsonl:1-2`) |
| Confirmed findings | `P0`: 0, `P1`: 2, `P2`: 3, `P3`: 0 (Total: 5) |

## Contents

- [Glossary](#glossary)
- [Findings Summary](#findings-summary)
- [Confirmed Defects](#confirmed-defects)
- [Unverified Risks and Open Decisions](#unverified-risks-and-open-decisions)
- [Checked-OK Areas](#checked-ok-areas)
- [Validation Limits](#validation-limits)

## Glossary

| Term | Definition |
| --- | --- |
| Committed decision | Immutable file `question-decision-<qid>.json` written via `writeFileSync` + `linkSync` to arbitrate first-writer-wins between `publishAnswer` (`kind: 'answer'`) and `expireQuestion` (`kind: 'expired'`). |
| Compatibility mailbox | Legacy files `answer-<qid>.json` and `question-expired.json` written best-effort after committing `question-decision-<qid>.json`. |
| Event task | Persisted MCP task record (`tasks/<taskId>.json`, `src/server/mcp-tasks.ts:151,160`) backed by `watchJob` that completes on the next observable job event (`stopped`, `paused`, `question`, `approval`). |
| Quota scope | Connector-defined bucket (`argon`, `3p`, or `gem` for `agy`; connector-wide or model-specific for `codex`) stored in `pauses.json`. |
| Reservation (`reserved`) | Slot-accounting flag on `JobMeta` held from queue promotion until worker and descendant process termination is verified. |

## Findings Summary

| ID | Priority | Component | Summary | Primary Location |
| --- | --- | --- | --- | --- |
| F1 | P1 | Tool dispatch / expiry | `agent_message` handler bypasses `JobManager.message()` expiry wait, throwing or steering a stopping worker while an expired question settles | `src/jobs/tools.ts:205-213` |
| F2 | P1 | MCP bridge server | `agent-bridge` deadline callback stops polling and treats a transient `readAnswer()` return or sentinel-equal answer text as expiry after `expireQuestion` returns `false`, hanging the worker | `src/bridge/agent-bridge.ts:150-184` |
| F3 | P2 | Bridge sampler / expiry | Live `bridgeSampler` (`recoverExpired = false`) clears `awaitingInput` and skips `process.stop()` when `question-expired.json` fails to write and `question.json` is unlinked | `src/jobs/bridge.ts:14-29,64-68` |
| F4 | P2 | Queue promotion / quota | `promote()` flips paused jobs `'paused' -> 'queued' -> 'paused'` when an extended scope pause outlives `job.resetAt`, and leaves peer jobs paused when a retry lifts a pause early | `src/jobs/manager.ts:795-816` |
| F5 | P2 | Process lifecycle | `startProcess` `killTimer` and error-triggered termination skip `complete()`, leaking file descriptors, snapshot intervals, and `onClosed` when a survivor holds stdio pipes | `src/jobs/proc.ts:494-539,667-673` |

## Confirmed Defects

### F1 (P1): `agent_message` tool handler bypasses `JobManager.message()` expiry synchronization

- **Location**: `src/jobs/tools.ts:205-213`, `src/jobs/manager.ts:528-547,559`
- **Trigger and failure**:
  1. A worker question expires on disk (`expireQuestion` commits `question-decision-<qid>.json` and `question-expired.json`) while the worker process is still stopping (`job.state === 'running'` in `meta.json` before `settle()` finishes).
  2. The orchestrator calls the `agent_message` MCP tool to resume the expired question (as instructed by `src/jobs/watch.ts:73`: `'Question expired; use agent_answer or agent_message to resume'`).
  3. `JobManager.message()` (`src/jobs/manager.ts:534-540`) checks `expiredQuestion(this.store.dir(jobId))` and awaits `active.finished` (or watches until the pause settles), and `src/jobs/bridge.test.ts:199` tests `manager.message()` directly. However, the `agent_message` tool registered in `src/jobs/tools.ts:205-213` never calls `manager.message()` and never checks `expiredQuestion(manager.store.dir(jobId))`.
  4. If `job.awaitingInput` is present on `meta.json`, `job.state === 'paused'` is `false`, so `tools.ts:208` throws `Error: Job needs input; use agent_answer (qid ...)`. If the question expired before the 500 ms sampler wrote `job.awaitingInput` to `meta.json`, `tools.ts:212` calls `manager.steer(jobId, message)` on the stopping worker instead of waiting for cleanup and resuming via `manager.send()`.
- **Evidence**:
  - `src/jobs/tools.ts:206-212`:
    ```ts
    const job = manager.store.get(jobId);
    const expiredQuestion = job.state === 'paused' && job.reason === 'question_expired';
    if ((job.awaitingInput && !expiredQuestion) || job.pendingApproval)
      throw new Error(`Job needs input; use agent_answer (qid ${job.awaitingInput?.qid ?? job.pendingApproval!.id})`);
    if (job.state === 'queued') throw new Error('Queued agents must start or stop before they can be messaged');
    if (job.state !== 'running') return { ...await manager.send(jobId, message, overrides), delivered: 'resumed' };
    return { ...await manager.steer(jobId, message), jobId };
    ```
  - `src/jobs/manager.ts:534-540`:
    ```ts
    const expiredInput = expiredQuestion(this.store.dir(jobId));
    if (expiredInput) {
      const active = this.active.get(jobId);
      if (active) { active.sample?.(); await active.finished; }
      else if (this.store.get(jobId).state === 'running')
        await this.watch(jobId, 0, { unlimited: true, observeOnly: true, untilNextEvent: { qid: expiredInput.qid } });
    }
    ```
- **Minimal fix**:
  - In `src/jobs/tools.ts:205-213`, run the `expiredQuestion(manager.store.dir(jobId))` settlement wait from `JobManager.message()` before reading `const job = manager.store.get(jobId)` (or delegate `tools.ts` to `manager.message()` after moving the `awaitingInput`/`pendingApproval`/`queued` guards into `manager.message()`), and remove the unreachable `if (job.awaitingInput)` branch in `JobManager.steer()` (`src/jobs/manager.ts:559`).

### F2 (P1): `agent-bridge` deadline fallback conflates transient `readAnswer()` lock or sentinel-matching answer with question expiry

- **Location**: `src/bridge/agent-bridge.ts:150-184`, `src/jobs/question-claim.ts:74,80-95`
- **Trigger and failure**:
  1. The orchestrator commits an answer (`question-decision-<id>.json` with `kind: 'answer'`) as the `deadline` timer fires in `src/bridge/agent-bridge.ts:150`.
  2. Line 158 calls `cleanup()`, stopping the 2-second poll timer (`clearInterval(timer)`).
  3. Line 162 calls `expireQuestion(dir, id)`, which sees `winner.kind === 'answer'` and returns `false`.
  4. Line 163 runs `else resolveAnswer(readAnswer() ?? QUESTION_EXPIRED_INSTRUCTION);`.
  5. `readAnswer()` calls `readAnswerFile(answerPath)` (`src/jobs/question-claim.ts:80-95`), which catches `TRANSIENT_FS_CODES = ['ENOENT', 'EBUSY', 'EPERM', 'EACCES']` and returns `undefined` if `readDecision` or `answer-<id>.json` is momentarily locked by a Windows scanner/indexer.
  6. `resolveAnswer` receives `QUESTION_EXPIRED_INSTRUCTION` (the same happens deterministically if the orchestrator's answer string equals `QUESTION_EXPIRED_INSTRUCTION`).
  7. Line 173 (`if (text === QUESTION_EXPIRED_INSTRUCTION)`) treats the call as expired and blocks forever at line 179 (`if (managed) await new Promise<never>(...)`), while `JobManager` sees the committed answer, clears `job.awaitingInput`, and never stops the worker—stranding the running job until `timeoutMin`.
- **Evidence**:
  - `src/bridge/agent-bridge.ts:158-165`:
    ```ts
    cleanup();
    if (late !== undefined) resolveAnswer(late);
    else {
      try {
        if (expireQuestion(dir, id)) resolveAnswer(QUESTION_EXPIRED_INSTRUCTION);
        else resolveAnswer(readAnswer() ?? QUESTION_EXPIRED_INSTRUCTION);
      } catch (error) { reject(error); }
    }
    ```
  - `src/bridge/agent-bridge.ts:173-184`:
    ```ts
    if (text === QUESTION_EXPIRED_INSTRUCTION) {
      let managed = true;
      try { statSync(join(dir, 'meta.json')); }
      catch (error) { managed = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
      // Metadata can settle before tree termination is confirmed. Never release an expired
      // call back to a managed worker, even during cancellation; its owner kills this process.
      if (managed) await new Promise<never>((_, reject) => {
        const abort = () => reject(new McpError(ErrorCode.InvalidRequest, 'Expired question cancelled'));
        extra.signal.addEventListener('abort', abort, { once: true });
        if (extra.signal.aborted) abort();
      });
    }
    ```
- **Minimal fix**:
  - Track expiry via a boolean flag (`let expired = false`) set only when `expireQuestion(dir, id)` returns `true`, rather than comparing `text === QUESTION_EXPIRED_INSTRUCTION`.
  - When `expireQuestion(dir, id)` returns `false` and `readAnswer()` is `undefined`, do not call `cleanup()` or resolve with `QUESTION_EXPIRED_INSTRUCTION`; keep the `setInterval(check, 2000)` poll active so the committed answer is delivered on the next tick.

### F3 (P2): Live `bridgeSampler` (`recoverExpired = false`) misses committed expiry when `question-expired.json` fails to write and `question.json` is unlinked

- **Location**: `src/jobs/bridge.ts:14,22,64-68`, `src/jobs/manager.ts:580,964,1032-1042`, `src/jobs/question-expiry.ts:16-17,21-40`, `src/connectors/codex/codexAppServer.ts:75-76,220-224,273-279,409-419,453-460`, `src/bridge/agent-bridge.ts:189-193`
- **Trigger and failure**:
  1. `expireQuestion(dir, qid)` (`src/jobs/question-expiry.ts:14-18`) commits `question-decision-<qid>.json` (`kind: 'expired'`), while the best-effort write to `question-expired.json` fails (caught and ignored at lines 16–17).
  2. On `codex app-server`, the native deadline (`src/connectors/codex/codexAppServer.ts:220-224`) runs `context.apply(handler.onInterrupt?.() ?? { close: true })` (which writes `turn/interrupt` to stdin at lines 455–458 without closing stdin or arming `closeGrace`) and calls `clearQuestion(message.id)`, which unlinks `question.json` (`codexAppServer.ts:76`). On `agy`/`codex exec`, if the worker CLI aborts the expired `ask_orchestrator` MCP call via `extra.signal`, `agent-bridge.ts:180-192` rejects and unlinks `question.json` in `finally`.
  3. While the child process is still running, `sampleBridge = bridgeSampler(this.store, job)` (`src/jobs/manager.ts:1032`) runs with default `recoverExpired = false` (`src/jobs/bridge.ts:14`). Once `question.json` is unlinked, `expiredQuestion(dir, false)` (`src/jobs/question-expiry.ts:21-40`) sees `ENOENT` on both `question-expired.json` and `question.json`, skips scanning `question-decision-*.json` because `recover` is `false` (line 34), and returns `undefined`.
  4. `sampleBridge` then catches `ENOENT` on `statSync(questionPath)` (`src/jobs/bridge.ts:32,64-68`), clears `job.awaitingInput = undefined` in `meta.json` (`src/jobs/manager.ts:1042`), leaves `job.reason` unset, and never calls `void process.stop()` (`src/jobs/manager.ts:1037-1039`).
  5. If `codex app-server` honors `turn/interrupt` and emits `turn/completed` (`codexAppServer.ts:409-419`), `finish()` (`lines 273-279`) applies `{ close: true, done: true }`, arming the 15s `closeGrace` timer (`src/jobs/proc.ts:465,476-490`), and post-exit `bridgeSampler(this.store, job, true)()` (`src/jobs/manager.ts:964`) recovers `question-decision-<qid>.json`. However:
     - During shutdown, `sampleBridge` (`recoverExpired = false`) overwrites `meta.json` with `job.awaitingInput = undefined`.
     - If `codex app-server` ignores `turn/interrupt` (never emitting `turn/completed`, so `finish()` / `closeGrace` is never armed; cf. `src/connectors/codex/codexAppServer.test.ts:314`), or if an `agy`/`codex exec` worker cancels the expired `ask_orchestrator` request and continues running, `sampleBridge` never sets `job.reason = 'question_expired'` and never calls `process.stop()`. Furthermore, any concurrent `JobManager.respond()` call (`src/jobs/manager.ts:576-580`) finds `question-decision-<qid>.json` via `expiredQuestion(this.store.dir(jobId))` (default `recover = true`) and awaits `active.finished` at line 580 while nothing stops the worker.
- **Evidence**:
  - `src/jobs/manager.ts:1032`: `const sampleBridge = bridgeSampler(this.store, job);`
  - `src/jobs/question-expiry.ts:34`: `for (const file of !question && recover ? readdirSync(dir) : []) {`
  - `src/connectors/codex/codexAppServer.ts:220-224`:
    ```ts
    if (expireQuestion(dirname(questionPath), qid)) {
      // Interrupt with the native request outstanding; do not let a tool reply restart work.
      context.apply(handler.onInterrupt?.() ?? { close: true });
      clearQuestion(message.id);
    }
    ```
  - `src/jobs/bridge.ts:64-68`:
    ```ts
    } catch (error) {
      if (!missing(error)) throw error;
      questionStamp = '';
      if (job.awaitingInput) { job.awaitingInput = undefined; changed = true; }
    }
    ```
- **Minimal fix**:
  - Pass `expectedQid = job.awaitingInput?.qid` into `expiredQuestion(dir, recoverExpired, job.awaitingInput?.qid)` (`src/jobs/bridge.ts:22`) so `expiredQuestion` checks `expectedQid ? readDecision(dir, expectedQid) : undefined` by direct path when `question-expired.json` and `question.json` are absent, and check `expiredQuestion(dir, true, job.awaitingInput?.qid)` in `src/jobs/bridge.ts:64-68` before clearing `job.awaitingInput`.

### F4 (P2): `promote()` flips quota-paused jobs `'paused' -> 'queued' -> 'paused'` when a scope pause is extended and leaves peer jobs paused when a pause is lifted early

- **Location**: `src/jobs/manager.ts:795-816`, `src/jobs/store.ts:99-101,208-211`
- **Trigger and failure**:
  1. **Spurious double transition on extended pause**: Job `J1` pauses on `usage_limit` with `resetAt = T1` (`seq = 1`), and its result is collected (`collected` marker written). A second job in the same quota scope hits a usage limit with `resetAt = T2 > T1` (or `resetAt = undefined`), extending the entry in `pauses.json` (`src/jobs/manager.ts:1219-1224`). When `now >= T1`, `promote()` (`src/jobs/manager.ts:795-800`) sees `J1.resetAt <= now`, saves `J1.state = 'queued'` to `meta.json` (which deletes `woken` and `collected` at `src/jobs/store.ts:209-211`), and then at lines 802–815 immediately matches the still-active `pause` in `pauses.json` and saves `J1.state = 'paused'`. Because `previous.state` is `'queued'`, `startsEvent` (`src/jobs/store.ts:100`) increments `J1.seq` to `2` and emits a duplicate `'paused'` event.
  2. **Stranded peer on early pause lift**: Job `J1` hits a usage limit (`resetAt = T_future` or `undefined`), and queued peer `J2` is moved to `state = 'paused'`, `reason = 'usage_limit'` by `promote()` (`src/jobs/manager.ts:807-815`). A manual retry (`requeue`) of `J1` succeeds before `T_future`, and `recordQuota` (`src/jobs/manager.ts:1226-1231`) removes the pause from `pauses.json`. Because line 795 only re-queues paused jobs when `job.resetAt && job.resetAt <= now`, `J2` remains stuck in `state = 'paused'` until `T_future` (or forever if `J2.resetAt === undefined`).
- **Evidence**:
  - `src/jobs/manager.ts:795-816`:
    ```ts
    if (job.state === 'paused' && job.reason !== 'question_expired' && job.resetAt && job.resetAt <= now) {
      job.state = 'queued';
      job.reason = undefined;
      job.resetAt = undefined;
      this.store.save(job, this.owner);
    }
    if (job.state !== 'queued') continue;
    const pause =
      !job.manualRequeue &&
      pauses.find(
        p => this.quotaMatches(p, job, true)
      );
    if (pause) {
      Object.assign(job, {
        state: 'paused',
        reason: 'usage_limit',
        resetAt: pause.resetAt,
        pauseModel: pause.model,
      });
      this.store.save(job, this.owner);
      continue;
    }
    ```
- **Minimal fix**:
  - Compute `const pause = !job.manualRequeue ? pauses.find(p => this.quotaMatches(p, job, true)) : undefined;` before line 795. If `job.state === 'paused' && job.reason !== 'question_expired'`, keep `job` paused when `pause` is present (updating `resetAt`/`pauseModel` in place only if changed), and transition `job` to `'queued'` when `!pause`. Update `aboutToStart` (`src/jobs/manager.ts:699-700`) so `pumpAvailable()` runs when a paused `usage_limit` job has no matching entry in `this.store.pauses()`.

### F5 (P2): `startProcess` `killTimer` and error-triggered termination skip `complete()`, leaking file descriptors, snapshot timers, and `onClosed`

- **Location**: `src/jobs/proc.ts:482-487,494-539,561,584,606,621,636,667-673`
- **Trigger and failure**:
  1. When `stop()` runs (`src/jobs/proc.ts:657-675`) and `killTree` throws `kill-failed` because a descendant cannot be killed and holds inherited `stdout`/`stderr` pipes open, `termination` catches the error at line 511 and sets `outcome.killFailed = true`.
  2. Unlike `armGrace()` (`src/jobs/proc.ts:483-487`), `beginTermination()` (`src/jobs/proc.ts:494-514`) does not destroy `child.stdout`/`child.stderr` or call `complete()` when `termination` settles. `proc.done` therefore waits the full `KILL_TIMEOUT_MS` (30s on Windows) even after `killTree` has already finished.
  3. When `killTimer` fires at line 669 (`finish({ ...outcome!, killFailed: true })`), it resolves `done` directly without calling `complete()`: `closed` stays `false`, the 10s Windows `snapshot` interval (`src/jobs/proc.ts:589`) keeps running, `inputHandler?.dispose?.()` is skipped, `fds` (`stdout.log`, `stderr.log` at line 534) stay open (blocking Windows directory removal), and `options.onClosed?.()` (`src/jobs/manager.ts:916-928`) is not invoked.
  4. Error paths that call `beginTermination()` without `stop()` (`src/jobs/proc.ts:561,584,606,621,636`) never arm `killTimer`, so if a surviving descendant holds stdio pipes open, `proc.done` never resolves.
- **Evidence**:
  - `src/jobs/proc.ts:494-514`:
    ```ts
    const beginTermination = () => {
      try { updateStdin(child?.stdin, { close: true }); } catch { /* Continue cleanup. */ }
      termination ??= spawnEvent
        .then(() => spawnReady)
        .then(async () => {
          let rows: ProcessRow[] | null | undefined;
          if (process.platform === 'win32' && root) {
            rows = await processRows().catch(() => null);
            if (rows) children = snapshotDescendants(rows, root, children);
            try {
              options.onSnapshot(children);
            } catch {
              /* Continue killing if persistence fails. */
            }
          }
          await killTree(root, children, child, rows);
        })
        .catch(() => {
          if (outcome) outcome.killFailed = true;
        });
    };
    ```
  - `src/jobs/proc.ts:667-673`:
    ```ts
    if (!closed) {
      // Give tree cleanup its full budget after the cooperative interrupt grace.
      killTimer ??= setTimeout(() => {
        finish({ ...outcome!, killFailed: true });
      }, KILL_TIMEOUT_MS);
      beginTermination();
    }
    ```
- **Minimal fix**:
  - Arm `killTimer` inside `beginTermination()`, attach `.finally(() => { if (closed) return; for (const stream of ['stdout', 'stderr'] as const) child?.[stream]?.destroy(); void complete(); })` to `termination`, and have `killTimer` set `outcome = { ...(outcome ?? { kind: 'error', code: null }), killFailed: true }`, destroy `child?.stdout` and `child?.stderr`, and run `complete()` without blocking on a hung `termination` promise.

## Unverified Risks and Open Decisions

1. **Windows 30-second cleanup budget under heavy host load (`src/jobs/proc.ts:16,175,324-346,501`)**:
   - `KILL_TIMEOUT_MS` is `30_000` ms on Windows (`src/jobs/proc.ts:16`), while `beginTermination()` + `killTree()` sequentially run up to two `processRows()` PowerShell calls (15s timeout each, `src/jobs/proc.ts:175,501,346`) and `taskkill.exe` (30s default timeout, `src/jobs/proc.ts:157,342`), plus per-batch `processRows()` when `targets.length > 40` (`src/jobs/proc.ts:337`). Under severe host contention or Modern Standby resume, sequential subprocess timeouts can exceed 30s and trigger `killFailed: true` before `after = await processRows()` finishes verifying termination. Whether to bound individual `processRows()`/`taskkill` calls inside `killTree` to fit within `KILL_TIMEOUT_MS` remains an open tuning decision.
2. **Transient Windows lock handling in `readDecision` and `expireQuestion` (`src/jobs/question-decision.ts:11-21,29-35`, `src/jobs/question-expiry.ts:10-12`)**:
   - `readDecision` (`src/jobs/question-decision.ts:13-20`) catches `ENOENT` and rethrows `EBUSY`/`EPERM`/`EACCES`, and `expireQuestion` (`src/jobs/question-expiry.ts:11`) reads `question.json` directly via `readFileSync`. Unlike `readForList` (`src/jobs/store.ts:173-187`), neither retries transient Windows scanner/indexer locks. In `codexAppServer.ts:225-228` and `manager.ts:1044`, errors thrown by `expireQuestion` are caught and retried on the next sampler tick, whereas in `agent-bridge.ts:162-164` an error thrown by `expireQuestion` rejects the tool promise.
3. **Defensive clearing of `answered` / `untilNextEvent` filter across `resumedJobId` (`src/server/mcp-tasks.ts:454-457`, `src/server/job-watch-progress.ts:54-57`)**:
   - When `agent_answer` resumes an expired question as a new job (`resumedJobId`), `mcp-tasks.ts:454-457` and `job-watch-progress.ts:54-57` pass the old job's `qid` and `before?.pendingApproval?.id` as the `answered` / `untilNextEvent` filter on the `resumedJobId` watch. No identity collision is currently reachable because `qid` values are generated via `randomUUID()` (`src/bridge/agent-bridge.ts:103`, `src/connectors/codex/codexAppServer.ts:118`) and `pendingApproval` is cleared before an expired question settles into `paused` (`src/jobs/manager.ts:973`, `src/connectors/codex/codexAppServer.ts:416-417`). Clearing the filter when `resumedJobId` is present remains a defensive cleanup.
4. **`agy` stdout tool-step events skip immediate `sampleApproval` (`src/jobs/manager.ts:893-896,909`)**:
   - `receive()` in `src/jobs/manager.ts:893-896` returns early on `if (parsed.toolStep)` before reaching `sampleApproval(this.store.dir(job.id), job)` at line 909. Approval sampling still occurs on the 500 ms `pump()` interval (`src/jobs/manager.ts:1041`), adding up to 500 ms latency before a hook-written approval is published to `meta.json`.
5. **Unused export `eventDelivered` (`src/jobs/watch.ts:8-10`)**:
   - After commit `74de0d2e`, `eventDelivered` is no longer imported by `src/server/mcp-tasks.ts` or any other module.

## Checked-OK Areas

| Area | Verified Implementation |
| --- | --- |
| First-writer-wins decision atomicity | `decideQuestion` (`src/jobs/question-decision.ts:23-38`) writes a temp file and uses `linkSync(temp, final)` so `answer` and `expired` cannot overwrite each other. |
| Orphan recovery of expired questions | `recoverOrphan` (`src/jobs/manager.ts:191-285`, specifically lines `193-202` and `274-284`) calls `expiredQuestion(this.store.dir(job.id))` (with `recover = true`) and transitions dead-owner jobs with an expired question to `state = 'paused'`, `reason = 'question_expired'`. |
| Watcher duplicate suppression & supersession | `watchJob` (`src/jobs/watch.ts:145-156`) claims each `(jobId, seq)` once per server process so concurrent watchers wait for the next event and return `alreadyDelivered: true` at terminal `'stopped'` events (`docs/agents-jobs.md:94`); non-terminal paused jobs transitioned by `followUpOf` or `requeuedFrom` are marked `state: 'killed'`, `reason: 'superseded'` by `supersede` (`src/jobs/manager.ts:652-661,789-793`), advancing `seq` and waking any waiting watcher. |
| Cleanup reservation and PID reuse safety | `killTree` (`src/jobs/proc.ts:320-354`), `snapshotDescendants` (`src/jobs/proc.ts:298-318`), and `processTreeAlive` (`src/jobs/proc.ts:230-247`) verify `startTime` before killing, reject parent-child edges where child `Start < parent.Start`, and retain `job.reserved = true` until `treeAlive` returns `false` (`src/jobs/manager.ts:725-730,920-926`). |
| Hidden-window Windows spawning | `safeSpawn` and `finalSpawnOptions` (`src/jobs/proc.ts:58-110`) enforce `windowsHide: true`, `shell: false`, strip `detached` on `win32`, reject non-`.exe`/`.com` targets before `cross-spawn` can fall back to `cmd.exe`, and route through the Job Object wrapper (`src/jobs/jobobject.ts`). |
| `agy` vs `codex` quota-pause scoping | `AgyConnector.quotaPauseScope` (`src/connectors/agy/agy.ts:101-103`) maps models into `argon`, `3p`, and `gem`; `quotaMatches` (`src/jobs/manager.ts:1203-1207`) isolates scoped `agy` pauses while legacy scope-less pauses block all groups until reset. |
| Task readiness before tool return | `ensureWatch` (`src/server/mcp-tasks.ts:227-242,290-299`) awaits `active.ready` (resolved by `watchJob`'s `onReady` after transition listeners are registered) and runs `active.sample?.()` before returning from `tasks.call`, `tasks/get`, or `tasks/list`. |

## Validation Limits

- Per review constraints, no build (`npm run build`), full test suite (`npm test`), linter (`npm run lint`), real-CLI smoke (`npm run smoke`), or `codex`/`agy`/`claude` CLI invocations were executed, and `dist/` was not modified.
- All findings were verified by static trace across `src/`, `tests/`, and git history (`e8c2d8c..a4e9839` and `2cb1590..a2ff9d5`).
- Open host-level items from `HANDOFF.md` (repeat full suite without Modern Standby overlap, 20-job fake-worker load, real-CLI smoke, and live Claude Code MCP client verification) were not re-run in this review pass.

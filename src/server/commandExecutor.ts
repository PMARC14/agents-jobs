import { StringDecoder } from 'node:string_decoder';
import { terminateHelper } from '../jobs/proc.js';
import { closedPipe, updateStdin, type StdinPlan } from '../jobs/stdin.js';
import { spawnCommand } from './processSpawner.js';
import { Logger } from './logger.js';

export interface CommandResult {
  ok: boolean;
  code: number | null;
  signal?: NodeJS.Signals;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  partialStdout?: string;
}

export interface RetryOptions {
  attempts: number;
  backoffMs: number;
  retryOn: ('timeout' | 'exit_nonzero' | 'spawn_error' | 'transient')[];
}

export interface ExecuteOptions {
  env?: NodeJS.ProcessEnv;
  onProgress?: (newOutput: string) => void;
  timeoutMs?: number;
  maxOutputBytes?: number;
  retry?: RetryOptions;
  cwd?: string;
  /**
   * Optional content to write to the child's stdin and then close.
   * Prompts use this pipe rather than the command line.
   */
  stdin?: string;
  stdinPlan?: StdinPlan;
  trimOutput?: boolean;
  /** Aborting terminates the child; the result is then a failure. */
  signal?: AbortSignal;
}

/**
 * Execute a command with streaming output and structured error handling
 */
export async function executeCommandDetailed(
  command: string,
  args: string[],
  options: ExecuteOptions = {}
): Promise<CommandResult> {
  const {
    onProgress,
    timeoutMs = 600000,
    maxOutputBytes = 50 * 1024 * 1024, // 50MB default
    retry,
    cwd,
    stdin,
    stdinPlan,
    trimOutput = true,
    signal,
  } = options;

  const env = options.env ?? process.env;
  let attempt = 0;
  const maxAttempts = retry?.attempts || 1;

  while (attempt < maxAttempts) {
    attempt++;
    const result = await executeOnce(command, args, {
      env,
      onProgress,
      timeoutMs,
      maxOutputBytes,
      cwd,
      stdin,
      stdinPlan,
      trimOutput,
      signal,
    });

    if (result.ok) return result;

    const isTransient = result.code === 75; // EX_TEMPFAIL convention
    const shouldRetry =
      retry &&
      ((result.timedOut && retry.retryOn.includes('timeout')) ||
        (result.code !== 0 && result.code !== null && retry.retryOn.includes('exit_nonzero')) ||
        (isTransient && retry.retryOn.includes('transient')) ||
        (result.code === null && !result.signal && retry.retryOn.includes('spawn_error')));

    if (!shouldRetry || attempt >= maxAttempts) return result;

    const delay = retry.backoffMs * Math.pow(2, attempt - 1);
    Logger.warn(`Retrying command after ${delay}ms (attempt ${attempt + 1}/${maxAttempts})`);
    await new Promise(resolve => setTimeout(resolve, delay));
  }

  throw new Error('Unexpected retry loop exit');
}

async function executeOnce(
  command: string,
  args: string[],
  {
    env,
    onProgress,
    timeoutMs,
    maxOutputBytes,
    cwd,
    stdin,
    stdinPlan,
    trimOutput,
    signal,
  }: Omit<ExecuteOptions, 'retry'>
): Promise<CommandResult> {
  return new Promise(resolve => {
    const startTime = Date.now();
    Logger.commandExecution(command, args, startTime);

    let childProcess;
    try {
      childProcess = spawnCommand(command, args, {
        shell: false,
        windowsHide: true,
        env,
        stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        ...(cwd ? { cwd } : {}),
      });
    } catch (error) {
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: String(error),
        timedOut: false,
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalStdoutBytes = 0;
    let isResolved = false;
    let outputExceeded = false;
    let stdinError: Error | undefined;
    let didTimeOut = false;
    // Synchronous tools have no job event pipeline; actions go straight to the child's stdin.
    const inputHandler = stdinPlan?.({
      apply: action => updateStdin(childProcess.stdin, action),
      emit: () => {},
    });
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBuffer = '';
    let stderrBuffer = '';
    const feedInput = (chunk: string, stream: 'stdout' | 'stderr', flush = false) => {
      if (!inputHandler) return;
      if (stream === 'stdout') {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop()!;
        if (flush && stdoutBuffer) {
          lines.push(stdoutBuffer);
          stdoutBuffer = '';
        }
        for (const line of lines) {
          const action = inputHandler(line.replace(/\r$/, ''), 'stdout');
          if (action) updateStdin(childProcess.stdin, action);
        }
      } else {
        stderrBuffer += chunk;
        const lines = stderrBuffer.split('\n');
        stderrBuffer = lines.pop()!;
        if (flush && stderrBuffer) {
          lines.push(stderrBuffer);
          stderrBuffer = '';
        }
        for (const line of lines) {
          const action = inputHandler(line.replace(/\r$/, ''), 'stderr');
          if (action) updateStdin(childProcess.stdin, action);
        }
      }
    };
    const closeInput = () => {
      try {
        updateStdin(childProcess.stdin, { close: true });
      } catch {
        /* Continue cleanup. */
      }
    };

    let killTimer: NodeJS.Timeout | undefined;
    let groupStopping = false;

    const settle = (code: number | null, exitSignal: NodeJS.Signals | null) => {
      if (isResolved) return;
      isResolved = true;
      closeInput();
      clearTimeout(timeoutId);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);

      feedInput(stdoutDecoder.end(), 'stdout', true);
      feedInput(stderrDecoder.end(), 'stderr', true);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8') || stdinError?.message || '';
      const timedOut = didTimeOut;

      Logger.commandComplete(startTime, code, stdout.length);

      resolve({
        ok: code === 0 && !outputExceeded && !stdinError && !timedOut,
        code,
        signal: exitSignal || undefined,
        stdout: trimOutput ? stdout.trim() : stdout,
        stderr: stderr.trim(),
        timedOut,
        partialStdout: outputExceeded ? stdout : undefined,
      });
    };

    // Windows: SIGTERM on every stop and a 5 s SIGKILL after a timeout, as before. POSIX: one
    // group kill (SIGTERM, then SIGKILL) that keeps escalating after the root exits, then a bounded
    // pipe drain so a descendant holding stdout cannot keep close from firing.
    const terminate = (isTimeout: boolean) => {
      if (isResolved) return;
      if (isTimeout) didTimeOut = true;
      closeInput();
      if (process.platform === 'win32') {
        childProcess.kill('SIGTERM');
        if (isTimeout) {
          Logger.warn(`Process timeout after ${timeoutMs}ms, sending SIGTERM`);
          killTimer = setTimeout(() => {
            if (!isResolved) {
              childProcess.kill('SIGKILL');
              Logger.error(`Process did not terminate, sending SIGKILL`);
            }
          }, 5000);
          killTimer.unref();
        }
        return;
      }
      if (isTimeout)
        Logger.warn(`Process timeout after ${timeoutMs}ms, stopping its process group`);
      if (groupStopping) return;
      groupStopping = true;
      void terminateHelper(childProcess).then(() =>
        settle(childProcess.exitCode, childProcess.signalCode)
      );
    };

    const timeoutId = setTimeout(() => terminate(true), timeoutMs || 600000);
    const onAbort = () => terminate(false);

    childProcess.stdout?.on('data', (data: Buffer) => {
      if (maxOutputBytes && totalStdoutBytes + data.length > maxOutputBytes) {
        if (!outputExceeded) {
          outputExceeded = true;
          Logger.warn(`Output exceeded ${maxOutputBytes} bytes, stopping collection`);
          terminate(false);
        }
        return;
      }
      feedInput(stdoutDecoder.write(data), 'stdout');
      stdoutChunks.push(data);
      totalStdoutBytes += data.length;
      if (onProgress) onProgress(data.toString('utf8'));
    });

    childProcess.stderr?.on('data', (data: Buffer) => {
      feedInput(stderrDecoder.write(data), 'stderr');
      stderrChunks.push(data);
    });

    childProcess.on('error', error => {
      if (!isResolved) {
        isResolved = true;
        closeInput();
        clearTimeout(timeoutId);
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', onAbort);
        Logger.error(`Process error:`, error);

        if ((error as any).code === 'ENOENT') {
          resolve({
            ok: false,
            code: null,
            stdout: '',
            stderr: `Command '${command}' not found. Is it installed and in PATH?`,
            timedOut: false,
          });
        } else {
          resolve({
            ok: false,
            code: null,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: error.message,
            timedOut: false,
          });
        }
      }
    });

    childProcess.on('close', (code, exitSignal) => settle(code, exitSignal));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    childProcess.stdin?.on('error', (error: Error) => {
      if (!closedPipe(error)) stdinError = error;
    });
    if (stdin !== undefined) {
      try {
        updateStdin(childProcess.stdin, { write: stdin, close: !inputHandler });
      } catch (error) {
        stdinError = error as Error;
        terminate(false);
      }
    }
  });
}

/**
 * Backward compatible wrapper that returns stdout string
 */
export async function executeCommand(
  command: string,
  args: string[],
  onProgress?: (newOutput: string) => void,
  timeoutMs: number = 600000,
  env?: NodeJS.ProcessEnv
): Promise<string> {
  const result = await executeCommandDetailed(command, args, {
    onProgress,
    timeoutMs,
    env,
  });
  if (!result.ok) {
    const errorMessage = result.stderr || 'Unknown error';
    throw new Error(
      result.timedOut
        ? `Command timed out after ${timeoutMs}ms`
        : `Command failed with exit code ${result.code}: ${errorMessage}`
    );
  }
  return result.stdout;
}

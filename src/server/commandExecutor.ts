import {
  resolveBinary,
  describeUnresolvedBinary,
  CODEX_PATH_ENV,
  childEnvWithAugmentedPath,
} from '../connectors/codex/binaryResolver.js';
import { StringDecoder } from 'node:string_decoder';
import { closedPipe, updateStdin, type StdinPlan } from '../jobs/stdin.js';
import { spawnCommand } from './processSpawner.js';
import { workerEnv } from '../jobs/worker-env.js';
import { CODEX_ENV_PASSTHROUGH } from '../connectors/codex/constants.js';
import { AGY_ENV_PASSTHROUGH } from '../connectors/agy/constants.js';
import { CLAUDE_ENV_PASSTHROUGH } from '../connectors/claude/constants.js';

/**
 * Environment for a vendor CLI's helper calls (version, model list): the worker allowlist plus that
 * CLI's own variables, with AGENTS_JOBS_PROBE so any `agents` server it loads is a zero-tool stub.
 * Other commands keep the server's environment.
 */
export function cliEnv(command: string): NodeJS.ProcessEnv {
  const probe = { AGENTS_JOBS_PROBE: '1' };
  if (command === 'codex') return workerEnv(childEnvWithAugmentedPath(), probe, undefined, CODEX_ENV_PASSTHROUGH);
  if (command === 'agy') return workerEnv(process.env, probe, undefined, AGY_ENV_PASSTHROUGH);
  if (command === 'claude') return workerEnv(process.env, probe, undefined, CLAUDE_ENV_PASSTHROUGH);
  return process.env;
}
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
  } = options;

  const env = options.env ?? cliEnv(command);
  if (command === 'codex') {
    const resolution = resolveBinary(command, CODEX_PATH_ENV);
    if (!resolution.resolved)
      return {
        ok: false,
        code: null,
        stdout: '',
        stderr: describeUnresolvedBinary(command, resolution, CODEX_PATH_ENV),
        timedOut: false,
      };
    command = resolution.command;
  }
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

    const timeoutId = setTimeout(() => {
      if (!isResolved) {
        didTimeOut = true;
        closeInput();
        childProcess.kill('SIGTERM');
        Logger.warn(`Process timeout after ${timeoutMs}ms, sending SIGTERM`);
        const killTimer = setTimeout(() => {
          if (!isResolved) {
            childProcess.kill('SIGKILL');
            Logger.error(`Process did not terminate, sending SIGKILL`);
          }
        }, 5000);
        killTimer.unref();
      }
    }, timeoutMs || 600000);

    childProcess.stdout?.on('data', (data: Buffer) => {
      if (maxOutputBytes && totalStdoutBytes + data.length > maxOutputBytes) {
        if (!outputExceeded) {
          outputExceeded = true;
          closeInput();
          Logger.warn(`Output exceeded ${maxOutputBytes} bytes, stopping collection`);
          childProcess.kill('SIGTERM');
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

    childProcess.on('close', (code, signal) => {
      if (!isResolved) {
        isResolved = true;
        closeInput();
        clearTimeout(timeoutId);

        feedInput(stdoutDecoder.end(), 'stdout', true);
        feedInput(stderrDecoder.end(), 'stderr', true);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8') || stdinError?.message || '';
        const timedOut = didTimeOut;

        Logger.commandComplete(startTime, code, stdout.length);

        resolve({
          ok: code === 0 && !outputExceeded && !stdinError && !timedOut,
          code,
          signal: signal || undefined,
          stdout: trimOutput ? stdout.trim() : stdout,
          stderr: stderr.trim(),
          timedOut,
          partialStdout: outputExceeded ? stdout : undefined,
        });
      }
    });
    childProcess.stdin?.on('error', (error: Error) => {
      if (!closedPipe(error)) stdinError = error;
    });
    if (stdin !== undefined) {
      try {
        updateStdin(childProcess.stdin, { write: stdin, close: !inputHandler });
      } catch (error) {
        stdinError = error as Error;
        closeInput();
        childProcess.kill('SIGTERM');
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
  timeoutMs: number = 600000
): Promise<string> {
  const result = await executeCommandDetailed(command, args, {
    onProgress,
    timeoutMs,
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

import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import type { Readable } from 'node:stream';
import type { GitReply, GitRequest } from '../../shared/files.ts';
import { FileError, resolved } from './ops.ts';

/** The maximum number of git processes that run at the same time. More invocations wait in {@link waiting}. */
const MAX_GIT_PROCESSES = 8;

/** The time in milliseconds between the SIGTERM for a git that must stop and its SIGKILL. */
const KILL_AFTER_MS = 5_000;

/** The number of places in use. A place is in use while its git runs. */
let running = 0;

/** The invocations that wait for a place, in the order of their arrival. Each function starts one invocation. */
const waiting: Array<() => void> = [];

/**
 * Runs a function when one of the {@link MAX_GIT_PROCESSES} places is free, and frees the place after it.
 *
 * @param fn The function to run.
 * @returns The result of the function.
 */
async function withPlace<T>(fn: () => Promise<T>): Promise<T> {
  if (running < MAX_GIT_PROCESSES) {
    running++;
  } else {
    await new Promise<void>((start) => waiting.push(start));
  }
  try {
    return await fn();
  } finally {
    // The next invocation takes the place directly, so the count stays the same.
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/**
 * Collects the output of a stream while it flows.
 *
 * @param stream The stream to read.
 * @param cap The maximum number of bytes to keep. The rest is read and dropped, so git never blocks on a full stream.
 * @returns A function that gives the bytes kept until now, decoded as UTF-8.
 */
function collect(stream: Readable, cap: number): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    if (size < cap) chunks.push(size + chunk.length <= cap ? chunk : chunk.subarray(0, cap - size));
    size += chunk.length;
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

/**
 * Runs git in one directory of the workspace and collects its output.
 *
 * An invocation waits when {@link MAX_GIT_PROCESSES} others run. Git gets SIGTERM at the time limit or when the
 * request is cancelled, so it can remove its lock files. A git that survives gets SIGKILL after {@link KILL_AFTER_MS}.
 *
 * @param root The workspace.
 * @param request The invocation.
 * @param cancelled Aborts when the client cancelled the request.
 * @returns The output and the exit code.
 * @throws {FileError} The refusal of the directory, and a 400 for a path that is not a directory.
 */
export async function runGit(
  root: string,
  request: GitRequest,
  cancelled: AbortSignal,
): Promise<GitReply> {
  const cwd = resolved(root, request.dir);
  if (!statSync(cwd).isDirectory()) throw new FileError(400, `not a directory: ${request.dir}`);
  return withPlace(async () => {
    if (cancelled.aborted) return { code: null, stdout: '', stderr: '' };

    const child = spawn('git', request.args, {
      cwd,
      env: { ...process.env, ...request.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = collect(child.stdout, request.maxOutput);
    const stderr = collect(child.stderr, request.maxOutput);

    let kill: NodeJS.Timeout | undefined;
    const stop = (): void => {
      child.kill('SIGTERM');
      kill ??= setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
    };
    const limit = setTimeout(stop, request.timeoutMs);
    cancelled.addEventListener('abort', stop);

    try {
      const code = await new Promise<number | null | Error>((resolve) => {
        child.on('error', resolve);
        child.on('close', resolve);
        // A process that a stopped git started can keep the output streams open, so the end of git is sufficient.
        child.on('exit', (exitCode) => {
          if (kill) resolve(exitCode);
        });
      });
      // An error here means that git did not start.
      if (code instanceof Error) return { code: null, stdout: '', stderr: code.message };
      return { code, stdout: stdout(), stderr: stderr() };
    } finally {
      clearTimeout(limit);
      clearTimeout(kill);
      cancelled.removeEventListener('abort', stop);
      child.stdout.destroy();
      child.stderr.destroy();
    }
  });
}

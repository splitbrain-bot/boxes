import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, test } from 'vitest';
import { setFileServiceSpawnerForTests } from '../files.ts';
import { inProcessFileService } from '../files-in-process.ts';
import {
  DIFF_PARSE_FLAGS,
  type GitResult,
  type GitRunner,
  type GitTarget,
  git,
  gitArgv,
  gitEnv,
  gitOut,
  headCommit,
  isTopLevel,
  setGitRunnerForTests,
} from './git.ts';

/** A target that names a box and a path inside it, as the service builds one. */
const target: GitTarget = { boxId: 'box-1', dir: '/workspace/project' };

/**
 * Installs a runner that records each call and answers with `result`.
 *
 * @param result The fields of the result that replace the default result, which is a success with empty output.
 * @returns The list of recorded calls, which grows with each call.
 */
function recorder(result: Partial<GitResult> = {}): {
  calls: Array<{ target: GitTarget; argv: string[]; env: Record<string, string> }>;
} {
  const calls: Array<{ target: GitTarget; argv: string[]; env: Record<string, string> }> = [];
  setGitRunnerForTests(async (called, argv, env) => {
    calls.push({ target: called, argv, env });
    return { ok: true, stdout: '', stderr: '', code: 0, ...result };
  });
  return { calls };
}

/**
 * A runner that starts git on this machine, in the directory the target names,
 * so the tests check the command line against real git.
 *
 * @param called The target whose directory git runs in.
 * @param argv The command line.
 * @param env The variables added to the environment.
 * @returns The result of git.
 */
const localGit: GitRunner = async (called, argv, env) => {
  try {
    const stdout = execFileSync(argv[0]!, argv.slice(1), {
      cwd: called.dir,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { ok: true, stdout, stderr: '', code: 0 };
  } catch (err) {
    const failed = err as { status?: number | null; stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
      code: failed.status ?? null,
    };
  }
};

afterEach(() => setGitRunnerForTests(null));

describe('the command line', () => {
  test('every invocation is git, with its flags as -c pairs', () => {
    const argv = gitArgv(['status', '--porcelain']);
    assert.equal(argv[0], 'git');
    const flags = argv.slice(1, argv.indexOf('status'));
    assert.equal(flags.length % 2, 0);
    for (let i = 0; i < flags.length; i += 2) assert.equal(flags[i], '-c');
  });

  test('non-ASCII paths stay unquoted, so they match the tree', () => {
    assert.ok(gitArgv(['status']).includes('core.quotepath=false'));
  });

  test('the subcommand and its arguments are passed through as they were given', () => {
    const argv = gitArgv(['rev-parse', '--verify', '--quiet', 'main^{commit}']);
    assert.deepEqual(argv.slice(argv.indexOf('rev-parse')), [
      'rev-parse',
      '--verify',
      '--quiet',
      'main^{commit}',
    ]);
  });

  test('a diff carries the flags the parser needs, ahead of what was asked for', () => {
    assert.deepEqual([...DIFF_PARSE_FLAGS], ['--no-ext-diff', '--no-textconv', '--no-color']);
    const argv = gitArgv(['diff', 'HEAD', '--', 'a.txt']);
    assert.deepEqual(argv.slice(argv.indexOf('diff')), [
      'diff',
      ...DIFF_PARSE_FLAGS,
      'HEAD',
      '--',
      'a.txt',
    ]);
  });

  test('a subcommand that is not a diff gets none of them', () => {
    assert.ok(!gitArgv(['status', '--porcelain']).includes('--no-textconv'));
  });
});

describe('the environment', () => {
  const env = gitEnv();

  test('takes no optional lock and never waits for a prompt', () => {
    assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  });

  test('a call that saves the index may take the optional lock', () => {
    const saving = gitEnv({ saveIndex: true });
    assert.equal(saving.GIT_OPTIONAL_LOCKS, undefined);
    assert.equal(saving.GIT_TERMINAL_PROMPT, '0');
  });

  test('a pathspec is a path, not a glob', () => {
    assert.equal(env.GIT_LITERAL_PATHSPECS, '1');
  });

  test('git writes one language, whatever the box is set to', () => {
    assert.equal(env.LC_ALL, 'C');
  });

  test('nothing of this process travels into the box', () => {
    // The runtime adds these variables to the environment of the container.
    assert.deepEqual(Object.keys(env).sort(), [
      'GIT_LITERAL_PATHSPECS',
      'GIT_OPTIONAL_LOCKS',
      'GIT_TERMINAL_PROMPT',
      'LC_ALL',
    ]);
  });
});

describe('where an invocation is addressed', () => {
  test('the container and the directory it was given, and the built argv', async () => {
    const { calls } = recorder();
    await git(target, ['status', '--porcelain']);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.target, target);
    assert.equal(calls[0]!.argv[0], 'git');
    assert.deepEqual(calls[0]!.env, gitEnv());
  });

  test('every helper goes through the same runner, with the same target', async () => {
    const { calls } = recorder({ stdout: 'abc\n' });
    await gitOut(target, ['ls-files']);
    await isTopLevel(target);
    await headCommit(target);
    assert.deepEqual(
      calls.map((call) => call.target),
      [target, target, target],
    );
    assert.deepEqual(
      calls.map((call) => call.argv.slice(call.argv.indexOf('-c') + 2)),
      [['ls-files'], ['rev-parse', '--show-prefix'], ['rev-parse', 'HEAD']],
    );
  });

  test('a runner that cannot reach the box answers like a git that failed', async () => {
    setGitRunnerForTests(async () => {
      throw new Error('no such container');
    });
    const result = await git(target, ['status']);
    assert.deepEqual(result, { ok: false, stdout: '', stderr: '', code: null });
  });
});

test('no file of the orchestrator can start a process of its own', () => {
  // The configuration of a repository can make git run commands, and this
  // process holds the runtime credentials. skill-repos.ts fetches into a new git
  // directory, which holds no configuration that a repository can set.
  const src = fileURLToPath(new URL('..', import.meta.url));
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .filter((file) => file !== 'skill-repos.ts')
    .filter((file) => readFileSync(join(src, file), 'utf8').includes('child_process'));
  assert.deepEqual(offenders, []);
});

describe('over a repository git really answers about', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'boxes-git-'));
    setGitRunnerForTests(localGit);
    const run = (...args: string[]): void => {
      execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    };
    run('init', '-q');
    run('config', 'user.email', 'test@example.com');
    run('config', 'user.name', 'test');
    writeFileSync(join(dir, 'tracked.txt'), 'x\n');
    run('add', '.');
    run('commit', '-q', '-m', 'init');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Makes the git target for the test repository, or for a directory in it.
   *
   * @param sub The directory relative to the repository, or '' for the repository root.
   * @returns The git target.
   */
  function here(sub = ''): GitTarget {
    return { boxId: 'box-1', dir: sub === '' ? dir : join(dir, sub) };
  }

  test('a subcommand runs in the directory and reports its output', async () => {
    const result = await git(here(), ['rev-parse', '--abbrev-ref', 'HEAD']);
    assert.equal(result.ok, true);
    assert.ok(result.stdout.trim().length > 0);
  });

  test('a non-zero exit is a result, not a throw', async () => {
    const result = await git(here(), ['rev-parse', '--verify', '--quiet', 'nosuchrev^{commit}']);
    assert.equal(result.ok, false);
    assert.equal(typeof result.code, 'number');
  });

  test('the top of a work tree is the top, and a directory inside it is not', async () => {
    mkdirSync(join(dir, 'sub'));
    assert.equal(await isTopLevel(here()), true);
    assert.equal(await isTopLevel(here('sub')), false);
    assert.match(await headCommit(here()), /^[0-9a-f]{40}$/);
  });

  test('outside a repository there is no top level and no HEAD', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'boxes-nogit-'));
    try {
      assert.equal(await isTopLevel({ boxId: 'box-1', dir: bare }), false);
      assert.equal(await headCommit({ boxId: 'box-1', dir: bare }), '');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('the default runner', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'boxes-git-'));
    mkdirSync(join(dir, 'project'));
    execFileSync('git', ['init', '-q'], { cwd: join(dir, 'project'), stdio: 'pipe' });
    setFileServiceSpawnerForTests(
      inProcessFileService(() => ({ workspace: dir, home: dir, nix: dir, tmp: dir })),
    );
  });

  afterEach(() => {
    setFileServiceSpawnerForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  test('runs git through the file service, in the directory of the target', async () => {
    assert.equal(await isTopLevel(target), true);
    assert.equal(await isTopLevel({ boxId: 'box-1', dir: '/workspace' }), false);
  });

  test('gives the output and the exit code of git', async () => {
    const result = await git(target, ['rev-parse', '--verify', '--quiet', 'nosuchrev^{commit}']);
    assert.deepEqual(result, { ok: false, stdout: '', stderr: '', code: 1 });
  });

  test('a directory outside the workspace answers like a git that failed', async () => {
    const result = await git({ boxId: 'box-1', dir: '/home/agent' }, ['--version']);
    assert.deepEqual(result, { ok: false, stdout: '', stderr: '', code: null });
  });
});

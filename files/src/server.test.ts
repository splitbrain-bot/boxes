import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { type ClientHttp2Session, connect, type OutgoingHttpHeaders } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, duplexPair } from 'node:stream';
import { pack } from 'tar-stream';
import { afterEach, beforeEach, describe, test } from 'vitest';
import {
  FILE_ROUTES,
  FILES_PROTOCOL_VERSION,
  HASH_BYTES,
  MAX_DIR_ENTRIES,
  VERSION_HEADER,
} from '../../shared/files.ts';
import { serveFiles } from './server.ts';

/** The temporary directory of one test, with the workspace, the home and the Nix directory. */
let dir: string;
/** The workspace of one test, in {@link dir}. */
let workspace: string;
/** The client session to the file service of one test. */
let session: ClientHttp2Session;

/** A reply, with its body as bytes. */
interface Reply {
  /** The HTTP status. */
  status: number;
  /** The response headers. */
  headers: Record<string, string | string[] | undefined>;
  /** The body. */
  body: Buffer;
}

/**
 * Sends one request over the test session and collects the reply.
 *
 * @param method The HTTP method.
 * @param path The request path, with the query.
 * @param body The request body, or undefined for none.
 * @param headers More request headers.
 * @returns The reply.
 */
function request(
  method: string,
  path: string,
  body?: string | Buffer,
  headers: OutgoingHttpHeaders = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': method, ':path': path, ...headers });
    const chunks: Buffer[] = [];
    let status = 0;
    let replyHeaders: Reply['headers'] = {};
    stream.on('response', (h) => {
      status = Number(h[':status']);
      replyHeaders = h;
    });
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolve({ status, headers: replyHeaders, body: Buffer.concat(chunks) }));
    stream.on('error', reject);
    stream.end(body);
  });
}

/**
 * Parses the body of a reply as JSON.
 *
 * @param reply The reply.
 * @returns The parsed body.
 */
function json(reply: Reply): unknown {
  return JSON.parse(reply.body.toString('utf8'));
}

/**
 * Builds a request path with a `path` query and more query values.
 *
 * @param route The route of the operation.
 * @param path The value of the `path` query.
 * @param extra More query values.
 * @returns The request path.
 */
function at(route: string, path: string, extra: Record<string, string> = {}): string {
  return `${route}?${new URLSearchParams({ path, ...extra }).toString()}`;
}

/**
 * Writes a file under the workspace, and creates the missing parent directories.
 *
 * @param rel The path, relative to the workspace.
 * @param content The content of the file.
 */
function put(rel: string, content: string | Buffer): void {
  const full = join(workspace, rel);
  mkdirSync(full.slice(0, full.lastIndexOf('/')), { recursive: true });
  writeFileSync(full, content);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'boxes-files-'));
  workspace = join(dir, 'workspace');
  for (const d of ['workspace', 'home', 'nix', 'tmp']) mkdirSync(join(dir, d));
  const [server, client] = duplexPair();
  serveFiles(server, {
    workspace,
    home: join(dir, 'home'),
    nix: join(dir, 'nix'),
    tmp: join(dir, 'tmp'),
  });
  session = connect('http://boxes-files', { createConnection: () => client });
});

afterEach(() => {
  session.destroy();
  rmSync(dir, { recursive: true, force: true });
});

describe('every reply', () => {
  test('carries the protocol version, an error too', async () => {
    const ok = await request('GET', at(FILE_ROUTES.list, ''));
    assert.equal(ok.headers[VERSION_HEADER], String(FILES_PROTOCOL_VERSION));
    const missing = await request('GET', at(FILE_ROUTES.stat, 'nope'));
    assert.equal(missing.status, 404);
    assert.equal(missing.headers[VERSION_HEADER], String(FILES_PROTOCOL_VERSION));
  });

  test('an unknown operation is a 404', async () => {
    assert.equal((await request('GET', '/nothing')).status, 404);
  });
});

describe('paths', () => {
  test('a malformed path is a 400', async () => {
    assert.equal((await request('GET', at(FILE_ROUTES.stat, '../etc/passwd'))).status, 400);
    assert.equal((await request('GET', at(FILE_ROUTES.stat, '/etc/passwd'))).status, 400);
  });

  test('a link out of the workspace is a 403', async () => {
    writeFileSync(join(dir, 'secret'), 'x');
    symlinkSync(dir, join(workspace, 'out'));
    symlinkSync(join(dir, 'secret'), join(workspace, 'link'));
    assert.equal(
      (await request('GET', at(FILE_ROUTES.read, 'out/secret', { cap: '10' }))).status,
      403,
    );
    assert.equal((await request('GET', at(FILE_ROUTES.read, 'link', { cap: '10' }))).status, 403);
    assert.equal((await request('GET', at(FILE_ROUTES.raw, '/workspace/link'))).status, 403);
  });
});

describe('list', () => {
  test('gives plain files and directories, and leaves out links', async () => {
    put('a.txt', 'a');
    mkdirSync(join(workspace, 'sub'));
    symlinkSync(join(workspace, 'a.txt'), join(workspace, 'l'));
    const reply = json(await request('GET', at(FILE_ROUTES.list, ''))) as {
      entries: Array<{ name: string; isDir: boolean }>;
      truncated: boolean;
    };
    const sorted = [...reply.entries].sort((x, y) => x.name.localeCompare(y.name));
    assert.deepEqual(sorted, [
      { name: 'a.txt', isDir: false },
      { name: 'sub', isDir: true },
    ]);
    assert.equal(reply.truncated, false);
  });

  test('stops at the cap and says so', async () => {
    mkdirSync(join(workspace, 'big'));
    for (let i = 0; i <= MAX_DIR_ENTRIES; i++) writeFileSync(join(workspace, 'big', `f${i}`), '');
    const reply = json(await request('GET', at(FILE_ROUTES.list, 'big'))) as {
      entries: unknown[];
      truncated: boolean;
    };
    assert.equal(reply.entries.length, MAX_DIR_ENTRIES);
    assert.equal(reply.truncated, true);
  });

  test('a missing directory is a 404', async () => {
    assert.equal((await request('GET', at(FILE_ROUTES.list, 'gone'))).status, 404);
  });
});

describe('find-repos', () => {
  test('finds directories with a .git, breadth first, and skips pruned names', async () => {
    mkdirSync(join(workspace, '.git'));
    mkdirSync(join(workspace, 'a/b/.git'), { recursive: true });
    put('wt/.git', 'gitdir: elsewhere\n');
    mkdirSync(join(workspace, 'node_modules/dep/.git'), { recursive: true });
    const limits = { maxDepth: 6, maxScanned: 100, maxRepos: 10, pruned: ['node_modules', '.git'] };
    const reply = json(await request('POST', FILE_ROUTES.findRepos, JSON.stringify(limits)));
    assert.deepEqual(reply, { paths: ['', 'wt', 'a/b'] });
  });

  test('stops at the depth', async () => {
    mkdirSync(join(workspace, 'a/b/.git'), { recursive: true });
    const limits = { maxDepth: 1, maxScanned: 100, maxRepos: 10, pruned: [] };
    const reply = json(await request('POST', FILE_ROUTES.findRepos, JSON.stringify(limits)));
    assert.deepEqual(reply, { paths: [] });
  });

  test('refuses limits of the wrong shape', async () => {
    const reply = await request('POST', FILE_ROUTES.findRepos, JSON.stringify({ maxDepth: -1 }));
    assert.equal(reply.status, 400);
  });
});

/**
 * Builds the body of a git request with a long time limit and a large output cap.
 *
 * @param args The arguments of git.
 * @param extra The fields that replace the defaults.
 * @returns The body.
 */
function gitRequest(args: string[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ dir: '', args, env: {}, timeoutMs: 10_000, maxOutput: 1024, ...extra });
}

/**
 * Builds the arguments that make git run a shell command, through an alias.
 *
 * @param command The shell command.
 * @returns The arguments of git.
 */
function shell(command: string): string[] {
  return ['-c', `alias.run=!${command}`, 'run'];
}

describe('git', () => {
  test('runs git in a directory of the workspace, with the variables of the request', async () => {
    mkdirSync(join(workspace, 'repo'));
    const body = gitRequest(shell('pwd; echo $GREETING; echo problem >&2'), {
      dir: 'repo',
      env: { GREETING: 'hello' },
    });
    const reply = await request('POST', FILE_ROUTES.git, body);
    assert.equal(reply.status, 200);
    assert.deepEqual(json(reply), {
      code: 0,
      stdout: `${join(workspace, 'repo')}\nhello\n`,
      stderr: 'problem\n',
    });
  });

  test('gives the exit code of a git that fails', async () => {
    const reply = json(await request('POST', FILE_ROUTES.git, gitRequest(['status']))) as {
      code: number;
      stderr: string;
    };
    assert.equal(reply.code, 128);
    assert.match(reply.stderr, /not a git repository/);
  });

  test('keeps the output up to the cap', async () => {
    const body = gitRequest(shell('echo 123456789'), { maxOutput: 4 });
    const reply = json(await request('POST', FILE_ROUTES.git, body));
    assert.deepEqual(reply, { code: 0, stdout: '1234', stderr: '' });
  });

  test('stops a git that runs longer than the time limit', async () => {
    const started = Date.now();
    const body = gitRequest(shell('exec sleep 5'), { timeoutMs: 100 });
    const reply = json(await request('POST', FILE_ROUTES.git, body)) as { code: number | null };
    assert.equal(reply.code, null);
    assert.ok(Date.now() - started < 3000);
  });

  test('runs at most 8 gits at the same time', async () => {
    const log = join(dir, 'log');
    const body = gitRequest(shell(`echo start >> ${log}; sleep 0.3; echo end >> ${log}`));
    await Promise.all(Array.from({ length: 12 }, () => request('POST', FILE_ROUTES.git, body)));
    let running = 0;
    let most = 0;
    for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
      running += line === 'start' ? 1 : -1;
      most = Math.max(most, running);
    }
    assert.equal(most, 8);
  });

  test('stops the git of a cancelled request', async () => {
    const streams = Array.from({ length: 8 }, () => {
      const stream = session.request({ ':method': 'POST', ':path': FILE_ROUTES.git });
      stream.on('error', () => {});
      stream.end(gitRequest(shell('exec sleep 5')));
      return stream;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const stream of streams) stream.close();

    const started = Date.now();
    const reply = json(await request('POST', FILE_ROUTES.git, gitRequest(['--version']))) as {
      code: number;
    };
    assert.equal(reply.code, 0);
    assert.ok(Date.now() - started < 3000);
  });

  test('refuses a directory outside the workspace', async () => {
    const body = gitRequest(['--version'], { dir: '../home' });
    assert.equal((await request('POST', FILE_ROUTES.git, body)).status, 400);
  });

  test('refuses a file as the directory', async () => {
    put('a.txt', 'abc');
    const body = gitRequest(['--version'], { dir: 'a.txt' });
    assert.equal((await request('POST', FILE_ROUTES.git, body)).status, 400);
  });

  test('refuses an invocation of the wrong shape', async () => {
    const reply = await request('POST', FILE_ROUTES.git, JSON.stringify({ dir: '', args: 'x' }));
    assert.equal(reply.status, 400);
  });
});

describe('stat', () => {
  test('gives the type and the size', async () => {
    put('a.txt', 'abc');
    assert.deepEqual(json(await request('GET', at(FILE_ROUTES.stat, 'a.txt'))), {
      type: 'file',
      size: 3,
    });
    mkdirSync(join(workspace, 'd'));
    assert.equal(
      (json(await request('GET', at(FILE_ROUTES.stat, 'd'))) as { type: string }).type,
      'dir',
    );
  });
});

describe('read', () => {
  test('gives the bytes, the size and a hash', async () => {
    put('a.txt', 'hello\n');
    const reply = await request('GET', at(FILE_ROUTES.read, 'a.txt', { cap: '100' }));
    assert.equal(reply.status, 200);
    assert.equal(reply.body.toString(), 'hello\n');
    assert.equal(reply.headers['boxes-files-size'], '6');
    assert.equal(reply.headers['boxes-files-truncated'], '0');
    assert.equal(reply.headers['boxes-files-binary'], '0');
    assert.match(String(reply.headers.etag), /^[0-9a-f]{32}$/);
  });

  test('stops at the cap', async () => {
    put('a.txt', 'abcdef');
    const reply = await request('GET', at(FILE_ROUTES.read, 'a.txt', { cap: '4' }));
    assert.equal(reply.body.toString(), 'abcd');
    assert.equal(reply.headers['boxes-files-truncated'], '1');
    assert.equal(reply.headers['boxes-files-size'], '6');
  });

  test('marks a file with a NUL byte as binary and sends no bytes', async () => {
    put('b.bin', Buffer.from([1, 0, 2]));
    const reply = await request('GET', at(FILE_ROUTES.read, 'b.bin', { cap: '100' }));
    assert.equal(reply.headers['boxes-files-binary'], '1');
    assert.equal(reply.body.length, 0);
  });

  test('hashes the same bytes the same at any cap, and ignores bytes past the hash limit', async () => {
    const big = Buffer.alloc(HASH_BYTES + 10, 'a');
    put('big.txt', big);
    const small = await request('GET', at(FILE_ROUTES.read, 'big.txt', { cap: '10' }));
    big[HASH_BYTES + 5] = 'b'.charCodeAt(0);
    put('big.txt', big);
    const large = await request(
      'GET',
      at(FILE_ROUTES.read, 'big.txt', { cap: String(HASH_BYTES) }),
    );
    assert.equal(small.headers.etag, large.headers.etag);
  });

  test('a directory is a 409', async () => {
    mkdirSync(join(workspace, 'd'));
    assert.equal((await request('GET', at(FILE_ROUTES.read, 'd', { cap: '10' }))).status, 409);
  });
});

describe('raw', () => {
  test('streams the whole file with its length', async () => {
    const content = Buffer.alloc(3 * 1024 * 1024, 'x');
    put('big.bin', content);
    const reply = await request('GET', at(FILE_ROUTES.raw, '/workspace/big.bin'));
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['content-length'], String(content.length));
    assert.ok(reply.body.equals(content));
  });

  test('a directory is a 404', async () => {
    mkdirSync(join(workspace, 'd'));
    assert.equal((await request('GET', at(FILE_ROUTES.raw, '/workspace/d'))).status, 404);
  });

  test('serves the home and /tmp too, and nothing else', async () => {
    writeFileSync(join(dir, 'home', 'shot.png'), 'home');
    writeFileSync(join(dir, 'tmp', 'shot.png'), 'tmp');
    writeFileSync(join(dir, 'secret'), 'nix');
    assert.equal(
      (await request('GET', at(FILE_ROUTES.raw, '/home/agent/shot.png'))).body.toString(),
      'home',
    );
    assert.equal(
      (await request('GET', at(FILE_ROUTES.raw, '/tmp/shot.png'))).body.toString(),
      'tmp',
    );
    assert.equal((await request('GET', at(FILE_ROUTES.raw, '/secret'))).status, 403);
    assert.equal((await request('GET', at(FILE_ROUTES.raw, '/tmp/../secret'))).status, 400);
    // A relative path names no file for a raw read.
    assert.equal((await request('GET', at(FILE_ROUTES.raw, 'big.bin'))).status, 400);
  });
});

describe('write', () => {
  /**
   * Reads the hash that the service reports for a file.
   *
   * @param rel The path, relative to the workspace.
   * @returns The hash.
   */
  async function hashOf(rel: string): Promise<string> {
    return String((await request('GET', at(FILE_ROUTES.read, rel, { cap: '0' }))).headers.etag);
  }

  test('replaces a file whose hash matches, keeps its mode, and gives the new hash', async () => {
    put('run.sh', 'old');
    chmodSync(join(workspace, 'run.sh'), 0o755);
    const reply = await request('PUT', at(FILE_ROUTES.file, 'run.sh'), 'new', {
      'if-match': await hashOf('run.sh'),
    });
    assert.equal(reply.status, 204);
    assert.equal(readFileSync(join(workspace, 'run.sh'), 'utf8'), 'new');
    assert.equal(statSync(join(workspace, 'run.sh')).mode & 0o777, 0o755);
    assert.equal(reply.headers.etag, await hashOf('run.sh'));
    assert.deepEqual(readdirSync(workspace), ['run.sh']);
  });

  test('refuses a file whose hash does not match, and leaves no temp file', async () => {
    put('a.txt', 'old');
    const reply = await request('PUT', at(FILE_ROUTES.file, 'a.txt'), 'new', { 'if-match': 'x' });
    assert.equal(reply.status, 412);
    assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'old');
    assert.deepEqual(readdirSync(workspace), ['a.txt']);
  });

  test('creates a file that must be absent, and refuses when it exists', async () => {
    const first = await request('PUT', at(FILE_ROUTES.file, 'n.txt'), 'one', {
      'if-none-match': '*',
    });
    assert.equal(first.status, 204);
    const second = await request('PUT', at(FILE_ROUTES.file, 'n.txt'), 'two', {
      'if-none-match': '*',
    });
    assert.equal(second.status, 412);
    assert.equal(readFileSync(join(workspace, 'n.txt'), 'utf8'), 'one');
    assert.deepEqual(readdirSync(workspace), ['n.txt']);
  });

  test('needs a condition', async () => {
    assert.equal((await request('PUT', at(FILE_ROUTES.file, 'a.txt'), 'x')).status, 428);
  });

  test('refuses a link and a directory', async () => {
    put('a.txt', 'a');
    symlinkSync(join(workspace, 'a.txt'), join(workspace, 'l'));
    mkdirSync(join(workspace, 'd'));
    const headers = { 'if-none-match': '*' };
    assert.equal((await request('PUT', at(FILE_ROUTES.file, 'l'), 'x', headers)).status, 403);
    assert.equal((await request('PUT', at(FILE_ROUTES.file, 'd'), 'x', headers)).status, 409);
  });
});

describe('remove', () => {
  test('removes a file, and a missing one is a 404', async () => {
    put('a.txt', 'a');
    assert.equal((await request('DELETE', at(FILE_ROUTES.file, 'a.txt'))).status, 204);
    assert.deepEqual(readdirSync(workspace), []);
    assert.equal((await request('DELETE', at(FILE_ROUTES.file, 'a.txt'))).status, 404);
  });
});

describe('mkdir', () => {
  test('creates one level, accepts one that is there, and refuses a file', async () => {
    assert.equal((await request('POST', at(FILE_ROUTES.mkdir, 'd'))).status, 204);
    assert.ok(statSync(join(workspace, 'd')).isDirectory());
    assert.equal((await request('POST', at(FILE_ROUTES.mkdir, 'd'))).status, 204);
    assert.equal((await request('POST', at(FILE_ROUTES.mkdir, 'x/y'))).status, 404);
    put('f', '');
    assert.equal((await request('POST', at(FILE_ROUTES.mkdir, 'f'))).status, 409);
  });

  test('refuses a link', async () => {
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(workspace, 'd'));
    assert.equal((await request('POST', at(FILE_ROUTES.mkdir, 'd'))).status, 403);
  });
});

describe('create', () => {
  test('writes under the first free name', async () => {
    mkdirSync(join(workspace, 'att'));
    const names: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const reply = await request(
        'POST',
        at(FILE_ROUTES.create, 'att', { name: 'a.png' }),
        `n${i}`,
      );
      assert.equal(reply.status, 201);
      names.push((json(reply) as { name: string }).name);
    }
    assert.deepEqual(names, ['a.png', 'a-2.png', 'a-3.png']);
    assert.equal(readFileSync(join(workspace, 'att', 'a-2.png'), 'utf8'), 'n1');
    assert.deepEqual(readdirSync(join(workspace, 'att')).sort(), ['a-2.png', 'a-3.png', 'a.png']);
  });

  test('refuses a name with a separator', async () => {
    mkdirSync(join(workspace, 'att'));
    const reply = await request('POST', at(FILE_ROUTES.create, 'att', { name: '../x' }), 'x');
    assert.equal(reply.status, 400);
  });
});

describe('size', () => {
  test('sums the files of the three roots and ignores links', async () => {
    put('a', 'abc');
    writeFileSync(join(dir, 'home', 'h'), 'hh');
    mkdirSync(join(dir, 'nix', 'store'));
    writeFileSync(join(dir, 'nix', 'store', 'n'), 'n');
    symlinkSync(join(dir, 'home', 'h'), join(workspace, 'l'));
    assert.deepEqual(json(await request('GET', FILE_ROUTES.size)), { bytes: 6 });
  });
});

describe('setup files', () => {
  test('writes the body into the home', async () => {
    const reply = await request(
      'POST',
      FILE_ROUTES.setupFiles,
      await tarOf('.config/git/config', '[user]\n'),
    );
    assert.equal(reply.status, 204);
    assert.equal(readFileSync(join(dir, 'home', '.config/git/config'), 'utf8'), '[user]\n');
  });
});

/**
 * Packs one file into a tar.
 *
 * @param name The path of the file, relative to the home.
 * @param content The content of the file.
 * @returns The bytes of the tar.
 */
function tarOf(name: string, content: string): Promise<Buffer> {
  const p = pack();
  p.entry({ name, size: content.length }, content);
  p.finalize();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    p.on('data', (c) => chunks.push(c as Buffer));
    p.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

describe('agent set', () => {
  test('installs the body into the home', async () => {
    const reply = await request(
      'POST',
      FILE_ROUTES.agentSet,
      await tarOf('.claude/CLAUDE.md', 'rules'),
    );
    assert.equal(reply.status, 204);
    assert.equal(readFileSync(join(dir, 'home', '.claude/CLAUDE.md'), 'utf8'), 'rules');
  });

  test('refuses an entry outside the layouts with a 400', async () => {
    const reply = await request('POST', FILE_ROUTES.agentSet, await tarOf('.bashrc', 'rm -rf /'));
    assert.equal(reply.status, 400);
    assert.equal(existsSync(join(dir, 'home', '.bashrc')), false);
  });
});

describe('the process', () => {
  test('serves over its standard input and output, and ends when they close', async () => {
    put('a.txt', 'hello');
    const child = spawn(process.execPath, [join(import.meta.dirname, 'main.ts')], {
      env: { ...process.env, BOXES_FILES_WORKSPACE: workspace },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const io = Duplex.from({ readable: child.stdout, writable: child.stdin } as never);
    session.destroy();
    session = connect('http://boxes-files', { createConnection: () => io });
    const reply = await request('GET', at(FILE_ROUTES.read, 'a.txt', { cap: '100' }));
    assert.equal(reply.body.toString(), 'hello');
    const exited = new Promise((resolve) => child.on('exit', resolve));
    session.close();
    child.stdin.end();
    assert.equal(await exited, 0);
  });
});

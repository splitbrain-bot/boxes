import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, Readable } from 'node:stream';
import Docker from 'dockerode';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FILES_COMMAND } from '../../../shared/files.ts';
import {
  type AgentMcpServer,
  REPLAY_METHOD,
  type ReplayParams,
  type TurnStateParams,
} from '../../../shared/types.ts';
import { AgentStore } from '../agents.ts';
import { ApiKeyStore } from '../api-keys.ts';
import { BoxManager } from '../boxes.ts';
import { config } from '../config.ts';
import { CredentialStore } from '../credentials.ts';
import { type Db, openDb, readHarnessCatalog } from '../db.ts';
import * as dk from '../docker.ts';
import { EgressManager } from '../egress.ts';
import { EgressProfileStore } from '../egress-profiles.ts';
import { setLogLevel } from '../log.ts';
import { McpSecretStore } from '../mcp-secrets.ts';
import { Notifier, type NotifyEvent } from '../notify.ts';
import { DockerRuntime } from '../runtime/docker.ts';
import { setRuntime } from '../runtime/runtime.ts';
import { listSessions } from '../worklog.ts';
import * as ws from '../workspaces.ts';
import { threadOf } from './broadcast.ts';
import { type DownstreamHandle, HISTORY_LOADING, THREAD_WORKING } from './upstream.ts';

// A turn is announced once its thread has gone quiet, so these tests wait for the quiet. Set to the shortest the
// config allows, before anything reads it.
process.env.AGENT_QUIET_SECONDS = '1';
process.env.AGENT_SETTLE_SECONDS = '1';

/**
 * One frame of a Docker-multiplexed stream, on stdout.
 *
 * @param text The payload.
 * @returns The frame.
 */
function frame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/**
 * An error the stand-in answers with, carrying its own JSON-RPC code. A plain
 * Error answers with -32002, the missing-resource code.
 */
class RpcError extends Error {
  /**
   * @param code The JSON-RPC error code.
   * @param message The error message.
   */
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** A JSON-RPC frame, in either direction. */
interface Rpc {
  /** The request id, absent on a notification. */
  id?: number | string;
  /** The method of a request or notification. */
  method?: string;
  /** The params of a request or notification. */
  params?: Record<string, unknown>;
}

/**
 * A stand-in adapter on the hijacked exec stream. The orchestrator's newline-delimited JSON-RPC comes in as writes,
 * and answers go back out as Docker frames.
 */
class FakeAdapter extends Duplex {
  /** Text written to the stand-in and not yet split into lines. */
  private buffer = '';
  /** Methods the orchestrator sent, in order. */
  readonly seen: string[] = [];

  /** @param answer Produces the result for each request, or an Error to refuse it. */
  constructor(private readonly answer: (msg: Rpc) => unknown | Promise<unknown>) {
    super();
  }

  /** Does nothing, because the stand-in pushes each answer as it produces it. */
  override _read(): void {}

  /**
   * Splits what the orchestrator writes into lines and handles each one.
   *
   * @param chunk The bytes written.
   * @param _enc The encoding of the chunk.
   * @param done Reports that the chunk is handled.
   */
  override _write(chunk: Buffer, _enc: string, done: (err?: Error) => void): void {
    this.buffer += chunk.toString('utf8');
    let cut = this.buffer.indexOf('\n');
    while (cut !== -1) {
      const line = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut + 1);
      if (line) this.handle(line);
      cut = this.buffer.indexOf('\n');
    }
    done();
  }

  /**
   * Sends a notification, the way an adapter's replay does.
   *
   * @param method The method of the notification.
   * @param params The params of the notification.
   */
  notify(method: string, params: unknown): void {
    this.push(frame(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`));
  }

  /**
   * Answers one request line. Notifications get no answer.
   *
   * @param line One line of JSON-RPC.
   */
  private handle(line: string): void {
    const msg = JSON.parse(line) as Rpc;
    if (msg.id === undefined || !msg.method) return;
    this.seen.push(msg.method);
    // An answer may be a promise, which is how a test holds one call open
    // while asserting on what is true meanwhile.
    void Promise.resolve(this.answer(msg)).then((result) => {
      const body =
        result instanceof RpcError
          ? { error: { code: result.code, message: result.message } }
          : result instanceof Error
            ? { error: { code: -32002, message: result.message } }
            : { result };
      this.push(frame(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body })}\n`));
    });
  }
}

/**
 * The `ps` output of the fake box, from which the gateway reads the work in the box and the pids that a stop
 * signals. The rows are parent-first, with the init, the adapter that the orchestrator launched, and the agent under
 * it.
 */
const BASE_PROCESSES: string[][] = [
  ['1', '0', '/sbin/docker-init'],
  ['19', '1', 'node /usr/local/bin/claude-agent-acp'],
  ['100', '19', 'claude --output-format stream-json --session-id=acp-gone'],
];

/** The box as this test is pretending to find it. Reset for every one. */
let processes: string[][] = [...BASE_PROCESSES];

/** Every `kill` the orchestrator ran in the box, as its arguments. */
let killed: string[][] = [];

/**
 * One hijacked exec stream carrying `text` on stdout, framed as Docker frames it.
 *
 * @param text The output of the exec.
 * @returns The stream.
 */
function execStream(text: string): Readable {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Readable.from([Buffer.concat([header, payload])]);
}

/** True while the fake container runs. */
let containerRunning = true;
/** Every line the logger wrote during a test. */
let written: string[] = [];

/**
 * A stand-in adapter, or a function that builds a fresh one per exec. A
 * respawn needs a fresh one, because killing an exec destroys its stream.
 */
type Standin = FakeAdapter | (() => FakeAdapter);

/**
 * The stand-in that answers for each adapter command in the box.
 *
 * Keyed by the program that the registry spawns for that harness, because it is the only part of the `docker exec`
 * call that names the adapter. One stand-in on its own answers whatever is spawned.
 */
type Standins = Standin | Record<string, Standin>;

/** The command of every adapter exec started, in order. */
let spawned: string[] = [];

/**
 * Installs a fake Docker whose adapter execs are the given stand-ins, and
 * whose short `ps` and `kill` execs read and record the box.
 *
 * @param adapter The stand-in for every adapter, or the stand-ins by adapter command.
 */
function fakeDocker(adapter: Standins): void {
  const byCommand =
    typeof adapter === 'function' || adapter instanceof FakeAdapter
      ? null
      : (adapter as Record<string, Standin>);
  const spawn = (cmd: string): FakeAdapter => {
    const standin = byCommand ? byCommand[cmd] : (adapter as Standin);
    if (!standin) throw new Error(`no stand-in adapter for ${cmd}`);
    return typeof standin === 'function' ? standin() : standin;
  };
  const modem = new Docker({ socketPath: '/var/run/docker.sock' }).modem;
  dk.setDockerForTests({
    modem,
    getContainer: () => ({
      start: async () => undefined,
      inspect: async () => ({ State: { Running: containerRunning } }),
      exec: async (opts: { Cmd?: string[] }) => {
        // A short command runs under `timeout`.
        const cmd = opts?.Cmd?.[0] === 'timeout' ? opts.Cmd.slice(3) : (opts?.Cmd ?? []);
        // The reading and the stop. Everything else is an adapter, which is a
        // long-lived stream rather than a command with an answer.
        if (cmd[0] === 'ps') {
          const rows = processes.map(([pid, ppid, args]) => `${pid} ${ppid} 0 ${args}`);
          return {
            start: async () => execStream(['  PID  PPID ELAPSED COMMAND', ...rows].join('\n')),
            inspect: async () => ({ ExitCode: 0 }),
          };
        }
        if (cmd[0] === 'kill') {
          killed.push(cmd.slice(1));
          return {
            start: async () => execStream(''),
            inspect: async () => ({ ExitCode: 0 }),
          };
        }
        // The file service gets a stream of its own, so its HTTP/2 bytes cannot reach a stand-in adapter.
        if (cmd[0] === FILES_COMMAND) {
          return {
            start: async () =>
              new Duplex({
                read() {
                  this.push(null);
                },
                write(_chunk, _enc, done) {
                  done();
                },
              }),
            inspect: async () => ({ ExitCode: 0 }),
          };
        }
        spawned.push(String(cmd[0]));
        return {
          start: async () => spawn(String(cmd[0])),
          inspect: async () => ({ ExitCode: 0 }),
        };
      },
    }),
    getNetwork: () => ({
      inspect: async () => ({ Containers: {} }),
      connect: async () => undefined,
    }),
    listContainers: async () => [],
  } as unknown as Docker);
}

/** The data directory of the current test. */
let dir: string;
/** The database of the current test. */
let db: Db;
/** The box manager of the current test. */
let manager: BoxManager;
/** The API keys of the test. */
let apiKeys: ApiKeyStore;
/** The agent store of the test. */
let agents: AgentStore;
/** The secret rows of the MCP servers of the test. */
let mcpSecrets: McpSecretStore;

/** Every event the gateway announced, in order. */
let announced: NotifyEvent[];

/** A notifier that records instead of sending. */
class RecordingNotifier extends Notifier {
  /**
   * Records the event.
   *
   * @param event The event to record.
   */
  override async notify(event: NotifyEvent): Promise<void> {
    announced.push(event);
  }
}

/**
 * A running box with two threads, the first of which was active last. Its
 * directories go under `dataDir`, which is the one the manager reads. The
 * box is set up already, so bringing it up spawns nothing but the adapter.
 *
 * @param dataDir The data directory that the manager reads.
 */
function seed(dataDir: string): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO boxes (id, name, profile, status, created_at, last_active_at, ready_at)
     VALUES ('s1', 'test', 'DEFAULT', 'running', ?, ?, ?)`,
  ).run(now, now, now);
  // A start refuses a box whose directories are gone.
  ws.createWorkspace(dataDir, 's1');
  ws.createHome(dataDir, 's1');
  for (const [id, acp, ordinal, active] of [
    ['t1', 'acp-gone', 1, now],
    ['t2', 'acp-kept', 2, now - 60_000],
  ] as const) {
    db.prepare(
      `INSERT INTO threads (id, box_id, acp_session_id, title, ordinal,
         created_at, last_active_at)
       VALUES (?, 's1', ?, NULL, ?, ?, ?)`,
    ).run(id, acp, ordinal, now, active);
  }
}

beforeEach(async () => {
  written = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  });
  dir = mkdtempSync(join(tmpdir(), 'boxes-upstream-'));
  process.env.DATA_DIR = dir;
  db = openDb(dir);
  const cfg = config();
  announced = [];
  processes = [...BASE_PROCESSES];
  killed = [];
  spawned = [];
  containerRunning = true;
  setRuntime(new DockerRuntime(cfg));
  // The environment of a box is built from the prepared policy.
  apiKeys = new ApiKeyStore(db, () => {});
  const egress = new EgressManager(
    cfg,
    new CredentialStore(db, () => {}, cfg.credentialSet),
    apiKeys,
    db,
  );
  await egress.prepare();
  mcpSecrets = new McpSecretStore(db, () => {});
  agents = new AgentStore(db, cfg.DATA_DIR, undefined, undefined, mcpSecrets);
  manager = new BoxManager(
    db,
    cfg,
    egress,
    new RecordingNotifier(db, cfg),
    agents,
    new EgressProfileStore(db),
  );
  // config() is memoised for the process, so the manager's DATA_DIR is the
  // first test's `dir`, not necessarily this test's.
  seed(cfg.DATA_DIR);
});

afterEach(() => {
  manager.closeAll();
  db.close();
  dk.setDockerForTests(null);
  setLogLevel('info');
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * One thread row as stored.
 *
 * @param id The thread id.
 * @returns The row.
 */
function thread(id: string): Record<string, unknown> {
  return db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as Record<string, unknown>;
}

/**
 * A browser watching one thread, recording what it was asked and told.
 *
 * @param id The handle id.
 * @param acpThreadId The thread it watches, or null before the pin.
 * @returns The handle, with its records.
 */
function fakeHandle(
  id: number,
  acpThreadId: string | null,
): DownstreamHandle & {
  asked: unknown[];
  told: unknown[];
  replays: ReplayParams[];
  closed: number;
} {
  return {
    id,
    acpThreadId,
    lastActiveAt: Date.now(),
    asked: [] as unknown[],
    told: [] as unknown[],
    /** Every replay notice this browser was sent. */
    replays: [] as ReplayParams[],
    closed: 0,
    notify(this: { told: unknown[]; replays: ReplayParams[] }, method, params) {
      if (method === REPLAY_METHOD) {
        this.replays.push(params as ReplayParams);
        return;
      }
      this.told.push(params);
    },
    request(this: { asked: unknown[] }, _method, params) {
      this.asked.push(params);
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    },
    close(this: { closed: number }) {
      this.closed++;
    },
  };
}

/**
 * A browser that shows a question and never answers it, and counts the questions it was shown and the questions
 * that were taken back.
 *
 * @param id The handle id.
 * @param acpThreadId The thread it watches.
 * @returns The handle, with its counters.
 */
function holdingHandle(
  id: number,
  acpThreadId: string,
): DownstreamHandle & { shown: number; withdrawn: number } {
  return {
    id,
    acpThreadId,
    lastActiveAt: Date.now(),
    shown: 0,
    withdrawn: 0,
    notify() {},
    request(this: { shown: number; withdrawn: number }, _method, _params, signal) {
      this.shown++;
      signal?.addEventListener('abort', () => {
        this.withdrawn++;
      });
      return new Promise<unknown>(() => {});
    },
    close() {},
  };
}

/**
 * A session/request_permission from the adapter, about one thread.
 *
 * @param acpThreadId The thread that asks.
 * @param id The request id, which tells two requests apart for a test that asks twice.
 * @returns The frame.
 */
function permissionFrame(acpThreadId: string, id = 9000): Buffer {
  return frame(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: acpThreadId,
        toolCall: { toolCallId: 'tc-1' },
        options: [{ optionId: 'yes', kind: 'allow_once' }],
      },
    })}\n`,
  );
}

test('a thread the adapter has forgotten is re-minted, and the others are left alone', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    // The stored thread was never prompted, so the SDK wrote no transcript.
    // The adapter reports that as a missing resource.
    if (msg.method === 'session/load') return new Error('Session not found');
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
    return {};
  });
  fakeDocker(adapter);

  await manager.upstream('s1').ensureStarted();

  // The latest thread keeps its row and its ordinal, and gets the freshly
  // minted conversation.
  assert.equal(thread('t1').acp_session_id, 'acp-fresh');
  assert.equal(thread('t1').ordinal, 1);
  // The box's other thread has a transcript of its own and is untouched.
  assert.equal(thread('t2').acp_session_id, 'acp-kept');
  const count = db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number };
  assert.equal(count.n, 2);
});

test('a thread the adapter still holds is replayed rather than replaced', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  await manager.upstream('s1').ensureStarted();

  assert.equal(thread('t1').acp_session_id, 'acp-gone');
  assert.ok(adapter.seen.includes('session/load'));
  assert.ok(!adapter.seen.includes('session/new'));
});

test('a box with no thread yet gets its first one recorded', async () => {
  db.prepare('DELETE FROM threads').run();

  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/new') return { sessionId: 'acp-first' };
    return {};
  });
  fakeDocker(adapter);

  await manager.upstream('s1').ensureStarted();

  const rows = db.prepare('SELECT * FROM threads').all() as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.acp_session_id, 'acp-first');
  assert.equal(rows[0]!.ordinal, 1);
  assert.ok(!adapter.seen.includes('session/load'));
});

test('every conversation is created asking for Fable and readable thinking', async () => {
  /** The `_meta` each session/load and session/new carried. */
  const meta: Array<{ method: string; meta: unknown }> = [];
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/load' || msg.method === 'session/new') {
      meta.push({
        method: msg.method,
        meta: (msg.params as { _meta?: unknown } | undefined)?._meta,
      });
    }
    // The stored thread is gone, so both paths run, with a load that fails and a fresh conversation that replaces
    // it.
    if (msg.method === 'session/load') return new Error('Session not found');
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
    return {};
  });
  fakeDocker(adapter);

  await manager.upstream('s1').ensureStarted();

  // `model` puts Fable in the picker, which the account's plan alone does not.
  // `display` makes a current model put text in its thinking blocks.
  const wanted = {
    claudeCode: {
      options: {
        model: 'fable',
        thinking: { type: 'enabled', budgetTokens: 10_000, display: 'summarized' },
      },
    },
  };
  assert.ok(meta.length >= 2);
  for (const call of meta) assert.deepEqual(call.meta, wanted, call.method);
});

test('forking is offered only when the adapter advertises the capability', async () => {
  const withFork = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') {
      return {
        protocolVersion: 1,
        // ACP spells a supported capability as an object, `{}` included.
        agentCapabilities: { sessionCapabilities: { fork: {} } },
      };
    }
    return {};
  });
  fakeDocker(withFork);

  const up = manager.upstream('s1');
  // Two adapters can run in one box, and each answers for its own harness.
  assert.equal(up.canFork('claude'), false, 'nothing is claimed before the adapter is reached');
  assert.equal(up.canFork('codex'), false);
  await up.ensureStarted();
  assert.equal(up.canFork('claude'), true);
  assert.equal(up.canFork('codex'), false, 'the other adapter has said nothing');
  // And it reaches the thread rows, which is where the fork button reads it.
  assert.deepEqual(
    (await manager.detail('s1')).threads.map((t) => t.canFork),
    [true, true],
  );
});

test('a title the adapter reports lands on the thread it is about', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);
  await manager.upstream('s1').ensureStarted();

  // A session_info_update for the thread that was not active last, to show the
  // title is routed by the update's own ACP id rather than by activity.
  adapter.push(
    frame(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-kept',
          update: { sessionUpdate: 'session_info_update', title: 'Refactor the proxy' },
        },
      })}\n`,
    ),
  );

  await expect.poll(() => thread('t2').title).toBe('Refactor the proxy');
  assert.equal(thread('t1').title, null);
});

test('a thread with no title is named after the prompt sent on it', async () => {
  fakeDocker(plainAdapter());
  const up = manager.upstream('s1');
  await up.ensureStarted();

  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [
      // The dashboard's own words about an attached file, passed over for
      // what the user typed under them.
      { type: 'text', text: '<attachments>\nThe user attached these files\n</attachments>' },
      { type: 'text', text: '  Make the proxy stop\nlogging bodies  ' },
    ],
  });
  assert.equal(thread('t1').title, 'Make the proxy stop');
  assert.equal(thread('t2').title, null, 'only the thread prompted is named');

  // A later prompt does not rename the thread. Only the agent replaces a name.
  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'and the headers' }],
  });
  assert.equal(thread('t1').title, 'Make the proxy stop');
});

test('a prompt with nothing to name a thread after leaves it on its ordinal', async () => {
  fakeDocker(plainAdapter());
  const up = manager.upstream('s1');
  await up.ensureStarted();

  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'image', data: 'x', mimeType: 'image/png' }],
  });
  assert.equal(thread('t1').title, null);
});

/**
 * An adapter that answers every steer with one outcome.
 *
 * @param outcome The outcome of the `_session/steering` answer.
 * @returns The stand-in.
 */
function steeringAdapter(outcome: string): FakeAdapter {
  return new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === '_session/steering') return { outcome };
    return {};
  });
}

/**
 * The texts of the user messages a browser was sent, in order.
 *
 * @param told The notifications the browser was sent.
 * @returns The texts.
 */
function userTexts(told: unknown[]): string[] {
  return told
    .map((p) => (p as { update?: { sessionUpdate?: string; content?: { text?: string } } }).update)
    .filter((u) => u?.sessionUpdate === 'user_message_chunk')
    .map((u) => String(u?.content?.text));
}

test('a steer is echoed once the adapter adds it to the running turn', async () => {
  fakeDocker(steeringAdapter('injected'));
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-gone');
  up.attach(reader);
  await up.ensureStarted();

  await up.forwardRequest('_session/steering', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'also check the tests' }],
  });
  assert.deepEqual(userTexts(reader.told), ['also check the tests']);
});

test('a steer without a running turn is not echoed, because the browser sends it as a prompt', async () => {
  fakeDocker(steeringAdapter('promptRequired'));
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-gone');
  up.attach(reader);
  await up.ensureStarted();

  await up.forwardRequest('_session/steering', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'also check the tests' }],
  });
  assert.deepEqual(userTexts(reader.told), []);
});

test('a new thread is minted, recorded and becomes the latest', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/new') return { sessionId: 'acp-third' };
    return {};
  });
  fakeDocker(adapter);

  const created = await manager.createThread('s1', undefined);

  assert.equal(created.acpSessionId, 'acp-third');
  // Past the highest the box has used, so "Thread 2" stays that thread's.
  assert.equal(created.ordinal, 3);
  assert.equal(created.title, null);
  // A connection that names no thread gets this thread from now on.
  assert.equal(manager.upstream('s1').latest?.id, created.id);
  assert.deepEqual(
    manager.threads('s1').map((t) => t.ordinal),
    [1, 2, 3],
  );
});

test('a fork asks the adapter to branch the named thread', async () => {
  let forkedFrom: unknown = null;
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/fork') {
      forkedFrom = msg.params?.sessionId;
      return { sessionId: 'acp-branch' };
    }
    return {};
  });
  fakeDocker(adapter);

  const created = await manager.createThread('s1', { from: 't2' });

  // The adapter's own id for the source, not the row id Boxes uses.
  assert.equal(forkedFrom, 'acp-kept');
  assert.equal(created.acpSessionId, 'acp-branch');
  // The source keeps its conversation, because a fork branches and does not move.
  assert.equal(thread('t2').acp_session_id, 'acp-kept');
});

test('forking a thread of another box is a 404 rather than a fork', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  await assert.rejects(
    () => manager.createThread('s1', { from: 'someone-elses-thread' }),
    (err: Error & { statusCode?: number }) => err.statusCode === 404,
  );
});

test('a prompt sets the running-turn flag on its own thread and no other', async () => {
  let releasePrompt = (): void => {};
  const held = new Promise<Record<string, never>>((resolve) => {
    releasePrompt = () => resolve({});
  });
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    // The turn ends only when the test releases it.
    if (msg.method === 'session/prompt') return held;
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  const inFlight = up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'a long job' }],
  });
  await expect.poll(() => thread('t1').turn_active).toBe(1);
  // The box's other conversation is not running anything.
  assert.equal(thread('t2').turn_active, 0);
  // And the box's own answer is derived from its threads.
  const summary = await manager.detail('s1');
  assert.equal(summary.turnActive, true);
  assert.deepEqual(
    summary.threads.map((t) => t.turnActive),
    [true, false],
  );

  releasePrompt();
  await inFlight;
  await expect.poll(() => thread('t1').turn_active).toBe(0);
  assert.equal((await manager.detail('s1')).turnActive, false);
});

test('a permission request goes to a browser watching the thread that asked', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  const working = fakeHandle(1, 'acp-gone');
  const exploring = fakeHandle(2, 'acp-kept');
  up.attach(working);
  up.attach(exploring);
  // The most recently active browser overall is on the other thread.
  exploring.lastActiveAt = Date.now() + 1000;

  adapter.push(permissionFrame('acp-gone'));

  await expect.poll(() => working.asked.length).toBe(1);
  assert.equal(exploring.asked.length, 0);
  assert.equal(manager.pending.countForBox('s1'), 0);
});

test('a permission request queues when only another thread has a browser', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  const elsewhere = fakeHandle(1, 'acp-kept');
  up.attach(elsewhere);

  adapter.push(permissionFrame('acp-gone'));

  // Nobody watches the thread that asked, so the request waits, as it does
  // with no browser attached at all.
  await expect.poll(() => manager.pending.countForBox('s1')).toBe(1);
  assert.equal(elsewhere.asked.length, 0);
  // It counts against the thread that asked, which the badge on that
  // thread's row reads.
  assert.deepEqual(
    (await manager.detail('s1')).threads.map((t) => t.pendingCount),
    [1, 0],
  );
});

test('a queued request is delivered only to a browser on its own thread', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  adapter.push(permissionFrame('acp-kept'));
  await expect.poll(() => manager.pending.countForBox('s1')).toBe(1);

  const wrongThread = fakeHandle(1, 'acp-gone');
  up.attach(wrongThread);
  up.flushPendingTo(wrongThread);
  assert.equal(wrongThread.asked.length, 0);

  const rightThread = fakeHandle(2, 'acp-kept');
  up.attach(rightThread);
  up.flushPendingTo(rightThread);
  await expect.poll(() => rightThread.asked.length).toBe(1);
});

test('a question one browser answers is taken back from the other', async () => {
  const adapter = plainAdapter();
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  adapter.push(permissionFrame('acp-kept'));
  await expect.poll(() => manager.pending.countForBox('s1')).toBe(1);

  // Two browsers on the thread are shown the same question, and only the
  // first answer counts.
  const waiting = holdingHandle(1, 'acp-kept');
  up.attach(waiting);
  up.flushPendingTo(waiting);
  await expect.poll(() => waiting.shown).toBe(1);

  const answering = fakeHandle(2, 'acp-kept');
  up.attach(answering);
  up.flushPendingTo(answering);

  // The other browser gets the question withdrawn.
  await expect.poll(() => waiting.withdrawn).toBe(1);
});

test('a respawn re-issues session/load for every watched thread', async () => {
  const loaded: string[] = [];
  fakeDocker(
    () =>
      new FakeAdapter((msg) => {
        if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
        if (msg.method === 'session/load') {
          loaded.push(String(msg.params?.sessionId));
          return {};
        }
        return {};
      }),
  );
  const up = manager.upstream('s1');
  await up.ensureStarted();
  assert.deepEqual(loaded, ['acp-gone']);

  // A browser on the thread that is not the box's default.
  up.attach(fakeHandle(1, 'acp-kept'));

  // The adapter dies and comes back. The browsers' sockets go to the gateway,
  // so nothing on their side notices.
  up.stop();
  await up.ensureStarted();

  assert.deepEqual(loaded, ['acp-gone', 'acp-gone', 'acp-kept']);
});

test('a respawn that cannot bring a watched thread back drops its browsers', async () => {
  let firstLoadDone = false;
  fakeDocker(
    () =>
      new FakeAdapter((msg) => {
        if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
        if (msg.method === 'session/load') {
          // The default thread always comes back. The watched one is gone by the time the adapter restarts.
          if (msg.params?.sessionId === 'acp-kept' && firstLoadDone) {
            return new Error('Session not found');
          }
          return {};
        }
        if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
        return {};
      }),
  );
  const up = manager.upstream('s1');
  await up.ensureStarted();
  firstLoadDone = true;

  const stranded = fakeHandle(1, 'acp-kept');
  up.attach(stranded);

  up.stop();
  await up.ensureStarted();

  // The adapter would now reject the pinned id, so the gateway closes the socket. The browser reconnects and pins
  // the next id of the thread.
  assert.equal(stranded.closed, 1);
  assert.equal(thread('t2').acp_session_id, null);
});

test('a respawn that re-mints the latest thread drops the browsers on its old id', async () => {
  let firstLoadDone = false;
  fakeDocker(
    () =>
      new FakeAdapter((msg) => {
        if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
        if (msg.method === 'session/load') {
          // The latest thread's own transcript is gone by the time the
          // adapter restarts, so its stored id is re-minted rather than
          // loaded back.
          if (msg.params?.sessionId === 'acp-gone' && firstLoadDone) {
            return new Error('Session not found');
          }
          return {};
        }
        if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
        return {};
      }),
  );
  const up = manager.upstream('s1');
  await up.ensureStarted();
  firstLoadDone = true;

  const stranded = fakeHandle(1, 'acp-gone');
  up.attach(stranded);

  up.stop();
  await up.ensureStarted();

  // The row names the fresh conversation now, so the id this browser is pinned to belongs to no thread. The
  // gateway closes the socket, and the next handshake pins the new id of the thread.
  assert.equal(thread('t1').acp_session_id, 'acp-fresh');
  assert.equal(stranded.closed, 1);
});

test('a connection pins the thread it named, and a bare one gets the latest', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');

  const named = fakeHandle(1, null);
  const bare = fakeHandle(2, null);
  up.attach(named);
  up.attach(bare);

  assert.equal(await up.pin(named, 't2'), 'acp-kept');
  assert.equal(await up.pin(bare, null), 'acp-gone');
  assert.equal(named.acpThreadId, 'acp-kept');
  assert.equal(bare.acpThreadId, 'acp-gone');

  // The latest thread follows the activity, not a stored choice.
  db.prepare('UPDATE threads SET last_active_at = ? WHERE id = ?').run(Date.now() + 1000, 't2');
  const later = fakeHandle(3, null);
  up.attach(later);
  assert.equal(await up.pin(later, null), 'acp-kept');
});

test('pinning to a thread the adapter has forgotten mints one for it', async () => {
  // The thread was minted and never prompted. The row exists, but its conversation did not survive the adapter
  // restart.
  db.prepare('UPDATE threads SET acp_session_id = NULL WHERE id = ?').run('t2');

  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/new') return { sessionId: 'acp-minted' };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');

  const handle = fakeHandle(1, null);
  up.attach(handle);

  // No transcript is lost, so a fresh conversation in that row repairs it,
  // and the pinned id is a live one.
  assert.equal(await up.pin(handle, 't2'), 'acp-minted');
  assert.equal(thread('t2').acp_session_id, 'acp-minted');
});

test('a fork starts in plan mode where a fresh thread starts in auto', async () => {
  const modeSet: Array<{ session: unknown; mode: unknown }> = [];
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') {
      return {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { fork: {} } },
      };
    }
    const modes = {
      currentModeId: 'default',
      availableModes: [{ id: 'auto' }, { id: 'plan' }, { id: 'default' }],
    };
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh', modes };
    // Like the Claude adapter, the fork answers without modes, and the load after it gives them.
    if (msg.method === 'session/fork') return { sessionId: 'acp-branch' };
    if (msg.method === 'session/load' && msg.params?.sessionId === 'acp-branch') return { modes };
    if (msg.method === 'session/set_mode') {
      modeSet.push({ session: msg.params?.sessionId, mode: msg.params?.modeId });
      return {};
    }
    return {};
  });
  fakeDocker(adapter);

  await manager.createThread('s1', undefined);
  await manager.createThread('s1', { from: 't2' });

  // The fork shares the source's checkout, so it starts somewhere that reads
  // rather than writes. It is the user's choice from then on.
  assert.deepEqual(modeSet, [
    { session: 'acp-fresh', mode: 'auto' },
    { session: 'acp-branch', mode: 'plan' },
  ]);
});

test('modes offered only as the config option in the mode category are used', async () => {
  const modeSet: Array<{ session: unknown; mode: unknown }> = [];
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') {
      return {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { fork: {} } },
      };
    }
    const configOptions = [
      {
        id: 'mode',
        category: 'mode',
        currentValue: 'default',
        options: [
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan', description: 'Edits no files.' },
          { value: 'default', name: 'Default' },
        ],
      },
    ];
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh', configOptions };
    if (msg.method === 'session/fork') return { sessionId: 'acp-branch' };
    if (msg.method === 'session/load' && msg.params?.sessionId === 'acp-branch') {
      return { configOptions };
    }
    if (msg.method === 'session/set_mode') {
      modeSet.push({ session: msg.params?.sessionId, mode: msg.params?.modeId });
      return {};
    }
    return {};
  });
  fakeDocker(adapter);

  await manager.createThread('s1', undefined);
  await manager.createThread('s1', { from: 't2' });

  assert.deepEqual(modeSet, [
    { session: 'acp-fresh', mode: 'auto' },
    { session: 'acp-branch', mode: 'plan' },
  ]);
  // The dialogs show the modes from the catalogue.
  assert.deepEqual(readHarnessCatalog(db, 'claude')?.modes, {
    currentModeId: 'default',
    availableModes: [
      { id: 'auto', name: 'Auto' },
      { id: 'plan', name: 'Plan', description: 'Edits no files.' },
      { id: 'default', name: 'Default' },
    ],
  });
});

test('an option that the chosen model brings is set on a new thread', async () => {
  const asked: string[] = [];
  const model = (currentValue: string) => ({
    id: 'model',
    category: 'model',
    currentValue,
    options: [{ value: 'small' }, { value: 'big' }],
  });
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    // The model of a new thread has no efforts, so the answer offers none.
    if (msg.method === 'session/new') {
      return { sessionId: 'acp-fresh', configOptions: [model('small')] };
    }
    if (msg.method === 'session/set_config_option') {
      asked.push(`${String(msg.params?.configId)} ${String(msg.params?.value)}`);
      return {
        configOptions: [
          model('big'),
          {
            id: 'effort',
            category: 'thought_level',
            currentValue: 'default',
            options: [{ value: 'default' }, { value: 'high' }],
          },
        ],
      };
    }
    return {};
  });
  fakeDocker(adapter);

  await manager.createThread('s1', {
    options: { harness: 'claude', config: { model: 'big', effort: 'high' } },
  });

  assert.deepEqual(asked, ['model big', 'effort high']);
  // The dialogs show the options of each model from the catalogue.
  const recorded = readHarnessCatalog(db, 'claude')?.modelOptions;
  assert.deepEqual(recorded?.small, []);
  assert.deepEqual(
    recorded?.big?.map((option) => option.id),
    ['effort'],
  );
});

/**
 * An adapter whose mode and model are per-process, the way a real one's are.
 *
 * Every spawn starts in `default` on `sonnet` and records what it is asked
 * for, so a test can say what the orchestrator put a thread back into after
 * the process that was holding the answer went away. `notify` speaks as the
 * live one, which is how an adapter reports a change it made itself.
 *
 * @param asked Receives each mode and model the adapter is asked for.
 * @returns The function that spawns a stand-in, and the function that sends an update as the live one.
 */
function forgetfulAdapter(asked: string[]): {
  spawn: () => FakeAdapter;
  notify: (update: unknown) => void;
} {
  let live: FakeAdapter | null = null;
  const state = () => ({
    modes: {
      currentModeId: 'default',
      availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }],
    },
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'sonnet',
        options: [{ value: 'sonnet' }, { value: 'opus' }],
      },
    ],
  });
  return {
    spawn: () => {
      live = new FakeAdapter((msg) => {
        if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
        if (msg.method === 'session/new') return { sessionId: 'acp-gone', ...state() };
        if (msg.method === 'session/load') return state();
        if (msg.method === 'session/set_mode') {
          asked.push(`mode ${String(msg.params?.modeId)}`);
          return {};
        }
        if (msg.method === 'session/set_config_option') {
          asked.push(`model ${String(msg.params?.value)}`);
          return {};
        }
        return {};
      });
      return live;
    },
    notify: (update) => live?.notify('session/update', { sessionId: 'acp-gone', update }),
  };
}

test('a respawn puts a loaded thread back in the mode it was left in', async () => {
  const asked: string[] = [];
  const adapter = forgetfulAdapter(asked);
  fakeDocker(adapter.spawn);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // t1 is stored with an adapter id, so the spawn loads it rather than
  // minting it.
  assert.deepEqual(asked, ['mode auto', 'model opus']);

  // The user switches to plan the way the header does, with a request that names the thread.
  asked.length = 0;
  await up.forwardRequest('session/set_mode', { sessionId: 'acp-gone', modeId: 'plan' });
  assert.deepEqual(asked, ['mode plan']);
  assert.equal(thread('t1').mode_id, 'plan');

  // The idle reaper stops the box, and returning to it starts it again.
  // The adapter is a fresh process in `default`, and the gateway puts the thread back.
  asked.length = 0;
  up.stop();
  await up.ensureStarted();
  assert.deepEqual(asked, ['mode plan', 'model opus']);
});

test("a respawn honours the adapter's own mode change over the last one asked for", async () => {
  const asked: string[] = [];
  const adapter = forgetfulAdapter(asked);
  fakeDocker(adapter.spawn);
  const up = manager.upstream('s1');
  await up.ensureStarted();
  await up.forwardRequest('session/set_mode', { sessionId: 'acp-gone', modeId: 'plan' });

  // An adapter leaves plan mode by itself once a plan is accepted, and says
  // so.
  adapter.notify({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
  await expect.poll(() => thread('t1').mode_id).toBe('auto');

  asked.length = 0;
  up.stop();
  await up.ensureStarted();
  // `auto`, not the `plan` that was the last thing anybody requested.
  assert.deepEqual(asked, ['mode auto', 'model opus']);
});

test('a respawn puts a loaded thread back on the model it was left on', async () => {
  const asked: string[] = [];
  const adapter = forgetfulAdapter(asked);
  fakeDocker(adapter.spawn);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // The gateway finds the model option by its category, not by its id.
  adapter.notify({
    sessionUpdate: 'config_option_update',
    configOptions: [{ id: 'model', category: 'model', currentValue: 'sonnet' }],
  });
  await expect.poll(() => thread('t1').config).toBe('{"model":"sonnet"}');

  // Left on sonnet, so it comes back on sonnet. The harness default applies
  // only to a thread nobody has chosen a model for.
  asked.length = 0;
  up.stop();
  await up.ensureStarted();
  assert.deepEqual(asked, ['mode auto']);
});

/**
 * A forgetful adapter that answers for both of the box's threads, naming
 * which one each request was about.
 *
 * Every spawn starts each thread in `default` on `sonnet`, so what a test
 * reads back is where the orchestrator put a thread rather than where the
 * adapter happened to be.
 *
 * @param asked Receives each load, mode and model request, with the thread it names.
 * @param gone The conversations it has no transcript for. It reports a load of one as a missing resource.
 * @returns The function that spawns a stand-in.
 */
function twoThreadAdapter(asked: string[], gone: Set<string> = new Set()): () => FakeAdapter {
  const state = () => ({
    modes: {
      currentModeId: 'default',
      availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }],
    },
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'sonnet',
        options: [{ value: 'sonnet' }, { value: 'opus' }],
      },
    ],
  });
  return () =>
    new FakeAdapter((msg) => {
      const session = String(msg.params?.sessionId ?? '');
      if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
      if (msg.method === 'session/new') return { sessionId: 'acp-minted', ...state() };
      if (msg.method === 'session/load') {
        if (gone.has(session)) return new Error('no transcript for that session');
        asked.push(`load ${session}`);
        return state();
      }
      if (msg.method === 'session/set_mode') {
        asked.push(`mode ${session} ${String(msg.params?.modeId)}`);
        return {};
      }
      if (msg.method === 'session/set_config_option') {
        asked.push(`model ${session} ${String(msg.params?.value)}`);
        return {};
      }
      return {};
    });
}

test('opening a thread the spawn did not load brings it up in its own mode', async () => {
  // t2 was left in auto half an hour ago, and the adapter holding that answer
  // has been and gone.
  db.prepare("UPDATE threads SET mode_id = 'auto' WHERE id = ?").run('t2');
  const asked: string[] = [];
  fakeDocker(twoThreadAdapter(asked));
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // The spawn reaches the box's latest thread and the ones browsers were
  // already watching. t2 is neither, so nothing has touched it yet.
  assert.deepEqual(asked, ['load acp-gone', 'mode acp-gone auto', 'model acp-gone opus']);

  asked.length = 0;
  const handle = fakeHandle(1, null);
  up.attach(handle);
  assert.equal(await up.pin(handle, 't2'), 'acp-kept');

  // Opening it brings it up in its stored mode and model.
  assert.deepEqual(asked, ['load acp-kept', 'mode acp-kept auto', 'model acp-kept opus']);

  // A second tab on the same thread joins the one the adapter is holding.
  asked.length = 0;
  const second = fakeHandle(2, null);
  up.attach(second);
  assert.equal(await up.pin(second, 't2'), 'acp-kept');
  assert.deepEqual(asked, []);
});

test('re-minting the latest thread keeps the mode and model its row remembers', async () => {
  // The thread was minted and never prompted. The row remembers its mode and model, and the adapter has no
  // transcript to bring back.
  db.prepare(`UPDATE threads SET mode_id = 'plan', config = '{"model":"opus"}' WHERE id = ?`).run(
    't1',
  );
  const asked: string[] = [];
  fakeDocker(twoThreadAdapter(asked, new Set(['acp-gone'])));
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // The row gets a fresh conversation but stays the same thread, so it starts in `plan` and not in the default
  // `auto`.
  assert.equal(thread('t1').acp_session_id, 'acp-minted');
  assert.deepEqual(asked, ['mode acp-minted plan', 'model acp-minted opus']);
});

/** The threads each session/fork named as its source, in order. */
let forkedFrom: unknown[] = [];
/** The threads each session/load asked for, in order. */
let loaded: string[] = [];

/**
 * An adapter that forks, and replays a thread's history when it is loaded.
 *
 * Like the real adapter, it answers a branch with a new id but writes nothing for the fork until it is prompted, so
 * loading the fork replays nothing. Only the source has a transcript.
 *
 * @param history The text that a load replays, by thread.
 * @returns The stand-in.
 */
function forkingAdapter(history: Record<string, string>): FakeAdapter {
  let branches = 0;
  forkedFrom = [];
  loaded = [];
  const adapter: FakeAdapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') {
      return {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { fork: {} } },
      };
    }
    if (msg.method === 'session/fork') {
      branches += 1;
      forkedFrom.push(msg.params?.sessionId);
      return { sessionId: `acp-branch-${branches}` };
    }
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
    if (msg.method === 'session/load') {
      const of = String(msg.params?.sessionId);
      loaded.push(of);
      const said = history[of];
      if (said) {
        adapter.notify('session/update', {
          sessionId: of,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } },
        });
      }
      return {};
    }
    return {};
  });
  return adapter;
}

test('a fork with no transcript of its own is shown the one it came from', async () => {
  fakeDocker(forkingAdapter({ 'acp-kept': 'what was said before the fork' }));
  const created = await manager.createThread('s1', { from: 't2' });
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-branch-1');
  up.attach(reader);

  // The loads of the spawn do not count for this test.
  loaded.length = 0;
  await up.forwardRequest(
    'session/load',
    { sessionId: 'acp-branch-1', cwd: '/workspace', mcpServers: [] },
    reader,
  );

  // The fork's log began as a copy of the source's log, tagged with the fork's id, because the browser that reads
  // it is pinned to the fork. The adapter gets no request to open it.
  assert.deepEqual(reader.told, [
    {
      sessionId: 'acp-branch-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'what was said before the fork' },
      },
    },
  ]);
  assert.deepEqual(loaded, []);
  assert.equal(thread(created.id).inherits_from, 't2');
});

test('forking a thread no browser has opened loads it first, for the fork to copy', async () => {
  fakeDocker(forkingAdapter({ 'acp-kept': 'what was said before the fork' }));
  const up = manager.upstream('s1');
  await up.ensureStarted();
  loaded.length = 0;

  // t2 is not the box's default and nobody is watching it, so the spawn
  // left it alone. Its conversation is what the fork is about to carry. The
  // Claude adapter then needs a load of the fork.
  await manager.createThread('s1', { from: 't2' });
  assert.deepEqual(loaded, ['acp-kept', 'acp-branch-1']);
});

test('two forks of a thread that is still loading share one load', async () => {
  // The load of the source is held open, so the second fork comes while the
  // first one still loads. A second load would replace the log of the first.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let branches = 0;
  loaded = [];
  fakeDocker(
    new FakeAdapter(async (msg) => {
      if (msg.method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } };
      }
      if (msg.method === 'session/fork') {
        branches += 1;
        return { sessionId: `acp-branch-${branches}` };
      }
      if (msg.method === 'session/load' && msg.params?.sessionId === 'acp-kept') {
        loaded.push('acp-kept');
        await held;
      }
      return {};
    }),
  );
  await manager.upstream('s1').ensureStarted();

  const forks = Promise.all([
    manager.createThread('s1', { from: 't2' }),
    manager.createThread('s1', { from: 't2' }),
  ]);
  await vi.waitFor(() => assert.equal(loaded.length, 1));
  release();
  const [first, second] = await forks;

  assert.deepEqual(loaded, ['acp-kept']);
  assert.notEqual(first.id, second.id);
  assert.equal(branches, 2);
});

test('a fork stops borrowing the moment it is prompted', async () => {
  fakeDocker(forkingAdapter({ 'acp-kept': 'what was said before the fork' }));
  const created = await manager.createThread('s1', { from: 't2' });
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-branch-1');
  up.attach(reader);

  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-branch-1',
    prompt: [{ type: 'text', text: 'and now something of my own' }],
  });
  reader.told.length = 0;
  loaded.length = 0;
  await up.forwardRequest(
    'session/load',
    { sessionId: 'acp-branch-1', cwd: '/workspace', mcpServers: [] },
    reader,
  );

  // The adapter writes the fork a transcript at its first prompt, so from here a restart loads the fork itself
  // and does not branch the source again. The browser still gets the conversation the fork carries, and then the
  // messages of the fork.
  assert.equal(thread(created.id).inherits_from, null);
  assert.deepEqual(loaded, []);
  assert.deepEqual(
    reader.told.map((p) => (p as { update: { content: { text: string } } }).update.content.text),
    ['what was said before the fork', 'and now something of my own'],
  );
});

test('a fork the adapter has forgotten is branched again rather than started empty', async () => {
  fakeDocker(forkingAdapter({}));
  const created = await manager.createThread('s1', { from: 't2' });
  const up = manager.upstream('s1');

  // An adapter restart leaves the fork without an id, because the fork was never prompted and has no transcript.
  db.prepare('UPDATE threads SET acp_session_id = NULL WHERE id = ?').run(created.id);
  const handle = fakeHandle(1, null);
  up.attach(handle);

  // The fork is branched again and not started empty, because the thread exists to carry the source's context.
  assert.equal(await up.pin(handle, created.id), 'acp-branch-2');
  assert.deepEqual(forkedFrom, ['acp-kept', 'acp-kept']);
  assert.equal(thread(created.id).inherits_from, 't2');
});

test('a fork whose source is gone too is started empty rather than left unpinnable', async () => {
  let branches = 0;
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') {
      return {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { fork: {} } },
      };
    }
    if (msg.method === 'session/fork') {
      branches += 1;
      // The first branch is the fork itself. By the second the adapter has
      // restarted, and the source turns out to have had no transcript either.
      return branches === 1 ? { sessionId: 'acp-branch' } : new Error('Session not found');
    }
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
    return {};
  });
  fakeDocker(adapter);
  const created = await manager.createThread('s1', { from: 't2' });
  const up = manager.upstream('s1');
  db.prepare('UPDATE threads SET acp_session_id = NULL WHERE id = ?').run(created.id);
  const handle = fakeHandle(1, null);
  up.attach(handle);

  // A thread with nothing to say is better than one the browser cannot pin
  // to anything at all.
  assert.equal(await up.pin(handle, created.id), 'acp-fresh');
});

/**
 * An adapter that answers everything, with prompts finishing immediately.
 *
 * @returns The stand-in.
 */
function plainAdapter(): FakeAdapter {
  return new FakeAdapter((msg) =>
    msg.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : {},
  );
}

/**
 * An adapter that replays a thread as a run of named messages. A resume needs them, because a browser names one
 * message and the gateway finds it in the log that the replay filled.
 *
 * @param history The updates that a load replays, by thread.
 * @returns The stand-in.
 */
function transcriptAdapter(history: Record<string, Array<Record<string, unknown>>>): FakeAdapter {
  loaded = [];
  const adapter: FakeAdapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
    if (msg.method === 'session/load') {
      const of = String(msg.params?.sessionId);
      loaded.push(of);
      for (const update of history[of] ?? []) {
        adapter.notify('session/update', { sessionId: of, update });
      }
      return {};
    }
    return {};
  });
  return adapter;
}

/**
 * One named message of a transcript, as the adapter replays it.
 *
 * @param role The speaker.
 * @param messageId The id of the message.
 * @param text The text of the message.
 * @returns The update.
 */
function said(role: 'user' | 'agent', messageId: string, text: string): Record<string, unknown> {
  return {
    sessionUpdate: `${role}_message_chunk`,
    messageId,
    content: { type: 'text', text },
  };
}

/** A three-message transcript on the thread these tests resume. */
const TRANSCRIPT = [
  said('user', 'm1', 'the first question'),
  said('agent', 'm2', 'the first answer'),
  said('user', 'm3', 'and while you were away'),
];

test('a browser that says how much it has is sent only the rest', async () => {
  fakeDocker(transcriptAdapter({ 'acp-kept': TRANSCRIPT }));
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-kept');
  up.attach(reader);
  await up.ensureStarted();
  reader.told.length = 0;

  await up.forwardRequest(
    'session/load',
    {
      sessionId: 'acp-kept',
      cwd: '/workspace',
      mcpServers: [],
      _meta: { boxes: { resumeFrom: 'm2' } },
    },
    reader,
  );

  // The message the browser named comes again with the tail, because a socket
  // can drop partway through a message.
  assert.deepEqual(reader.replays, [{ sessionId: 'acp-kept', resumed: true, truncated: false }]);
  // Answered from the log the spawn filled. The adapter loaded the thread
  // once, on the way up.
  assert.deepEqual(loaded, ['acp-gone', 'acp-kept']);
  assert.deepEqual(
    reader.told.map((p) => (p as { update: { messageId: string } }).update.messageId),
    ['m2', 'm3'],
  );
});

test('a resume point the transcript no longer holds is answered with all of it', async () => {
  fakeDocker(transcriptAdapter({ 'acp-kept': TRANSCRIPT }));
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-kept');
  up.attach(reader);
  await up.ensureStarted();
  reader.told.length = 0;

  await up.forwardRequest(
    'session/load',
    {
      sessionId: 'acp-kept',
      cwd: '/workspace',
      mcpServers: [],
      _meta: { boxes: { resumeFrom: 'm-compacted-away' } },
    },
    reader,
  );

  // The whole thread goes out, and the browser learns before any of it lands
  // that it has to rebuild.
  assert.deepEqual(reader.replays, [{ sessionId: 'acp-kept', resumed: false, truncated: false }]);
  assert.deepEqual(
    reader.told.map((p) => (p as { update: { messageId: string } }).update.messageId),
    ['m1', 'm2', 'm3'],
  );
});

test('a browser that asks for no resume point is sent the thread whole', async () => {
  fakeDocker(transcriptAdapter({ 'acp-kept': TRANSCRIPT }));
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-kept');
  up.attach(reader);
  await up.ensureStarted();
  reader.told.length = 0;

  await up.forwardRequest(
    'session/load',
    { sessionId: 'acp-kept', cwd: '/workspace', mcpServers: [] },
    reader,
  );

  assert.deepEqual(reader.replays, [{ sessionId: 'acp-kept', resumed: false, truncated: false }]);
  assert.equal(reader.told.length, 3);
});

test('a browser reconnecting mid-turn is sent the rest of the turn as well', async () => {
  const adapter = transcriptAdapter({ 'acp-kept': TRANSCRIPT });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-kept');
  up.attach(reader);
  await up.ensureStarted();
  reader.told.length = 0;

  // The browser's socket drops while the agent streams a message that the transcript does not have yet.
  up.detach(reader);
  adapter.notify('session/update', {
    sessionId: 'acp-kept',
    update: said('agent', 'm4', 'the answer being written'),
  });
  await expect.poll(() => up.speakingThreads).toEqual(['acp-kept']);

  // The browser comes back and holds the thread up to m2. The log holds the turn's chunk as well as the
  // transcript, so the adapter gets no request to replay it.
  up.attach(reader);
  await up.forwardRequest(
    'session/load',
    {
      sessionId: 'acp-kept',
      cwd: '/workspace',
      mcpServers: [],
      _meta: { boxes: { resumeFrom: 'm2' } },
    },
    reader,
  );

  assert.deepEqual(reader.replays, [{ sessionId: 'acp-kept', resumed: true, truncated: false }]);
  assert.deepEqual(
    reader.told
      .map((p) => (p as { update?: { messageId?: string } }).update?.messageId)
      .filter(Boolean),
    ['m2', 'm3', 'm4'],
  );
  assert.deepEqual(loaded, ['acp-gone', 'acp-kept']);
});

/** The load a browser sends to ask for a thread's full history. */
const FULL_LOAD = {
  sessionId: 'acp-kept',
  cwd: '/workspace',
  mcpServers: [],
  _meta: { boxes: { full: true } },
};

/**
 * The message ids of the updates a browser was sent, in order.
 *
 * @param told The updates the browser was sent.
 * @returns The message ids.
 */
function messageIds(told: unknown[]): string[] {
  return told
    .map((p) => (p as { update?: { messageId?: string } }).update?.messageId)
    .filter((id): id is string => id !== undefined);
}

test('a browser asking for the full history is sent a new replay, and nobody else is', async () => {
  fakeDocker(transcriptAdapter({ 'acp-kept': TRANSCRIPT }));
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-kept');
  const other = fakeHandle(2, 'acp-kept');
  up.attach(reader);
  up.attach(other);
  await up.ensureStarted();
  reader.told.length = 0;
  other.told.length = 0;

  await up.forwardRequest('session/load', FULL_LOAD, reader);

  // The adapter was asked again, and the whole thread went to the asker.
  assert.deepEqual(loaded, ['acp-gone', 'acp-kept', 'acp-kept']);
  assert.deepEqual(reader.replays, [{ sessionId: 'acp-kept', resumed: false, truncated: false }]);
  assert.deepEqual(messageIds(reader.told), ['m1', 'm2', 'm3']);
  assert.deepEqual(other.told, []);

  // The log did not take the replay in a second time.
  const late = fakeHandle(3, 'acp-kept');
  up.attach(late);
  await up.forwardRequest(
    'session/load',
    { sessionId: 'acp-kept', cwd: '/workspace', mcpServers: [] },
    late,
  );
  assert.deepEqual(messageIds(late.told), ['m1', 'm2', 'm3']);
});

test('the full history is refused while the agent is talking', async () => {
  const adapter = transcriptAdapter({ 'acp-kept': TRANSCRIPT });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-kept');
  up.attach(reader);
  await up.ensureStarted();

  adapter.notify('session/update', {
    sessionId: 'acp-kept',
    update: said('agent', 'm4', 'the answer being written'),
  });
  await expect.poll(() => up.speakingThreads).toEqual(['acp-kept']);

  await expect(up.forwardRequest('session/load', FULL_LOAD, reader)).rejects.toThrow(
    THREAD_WORKING,
  );
  assert.deepEqual(loaded, ['acp-gone', 'acp-kept']);
});

test('a prompt is refused while the full history loads', async () => {
  let loads = 0;
  let release = (): void => {};
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/load' && msg.params?.sessionId === 'acp-kept') {
      loads++;
      // The first load brings the thread up. The second one is the full
      // history, and it waits.
      if (loads > 1) return new Promise((resolve) => (release = () => resolve({})));
    }
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-kept');
  up.attach(reader);
  await up.ensureStarted();

  const full = up.forwardRequest('session/load', FULL_LOAD, reader);
  await expect.poll(() => loads).toBe(2);

  await expect(
    up.forwardRequest(
      'session/prompt',
      { sessionId: 'acp-kept', prompt: [{ type: 'text', text: 'hello' }] },
      reader,
    ),
  ).rejects.toThrow(HISTORY_LOADING);
  assert.equal(adapter.seen.includes('session/prompt'), false);

  release();
  await full;
});

test("a browser's load answers with the thread's modes and options", async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/load') {
      return {
        modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] },
        configOptions: [{ id: 'model', category: 'model', currentValue: 'opus' }],
      };
    }
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-gone');
  up.attach(reader);
  await up.ensureStarted();

  // The adapter has since put the thread in another mode, and said so.
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
  });
  await expect.poll(() => thread('t1').mode_id).toBe('plan');

  // The answer is the one the adapter gave when the gateway loaded the thread, kept current. The browser's own
  // load does not reach the adapter.
  const answer = await up.forwardRequest(
    'session/load',
    { sessionId: 'acp-gone', cwd: '/workspace', mcpServers: [] },
    reader,
  );
  assert.deepEqual(answer, {
    modes: { currentModeId: 'plan', availableModes: [{ id: 'auto' }, { id: 'plan' }] },
    configOptions: [{ id: 'model', category: 'model', currentValue: 'opus' }],
  });
});

/**
 * The answer to a browser's load of one thread, as the current mode and the current value of each option.
 *
 * @param up The upstream of the box.
 * @param reader The browser that loads the thread.
 * @param acpThreadId The adapter's id for the thread.
 * @returns The current mode and the option values by option id.
 */
async function loadAnswer(
  up: ReturnType<BoxManager['upstream']>,
  reader: DownstreamHandle,
  acpThreadId: string,
): Promise<{ mode: unknown; config: Record<string, unknown> }> {
  const answer = (await up.forwardRequest(
    'session/load',
    { sessionId: acpThreadId, cwd: '/workspace', mcpServers: [] },
    reader,
  )) as { modes: { currentModeId: string } | null; configOptions: Array<Record<string, unknown>> };
  return {
    mode: answer.modes?.currentModeId,
    config: Object.fromEntries(
      answer.configOptions.map((option) => [option.id, option.currentValue]),
    ),
  };
}

test("a browser's load answers with the mode and model the gateway put the thread in", async () => {
  // Like the Claude adapter, this one sends no update for a requested change.
  const adapter = forgetfulAdapter([]);
  fakeDocker(adapter.spawn);
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-gone');
  up.attach(reader);
  await up.ensureStarted();

  // The load came back in `default` on `sonnet`, and the gateway moved it.
  assert.deepEqual(await loadAnswer(up, reader, 'acp-gone'), {
    mode: 'auto',
    config: { model: 'opus' },
  });

  // A change from a browser is what the next browser opens on too.
  await up.forwardRequest('session/set_mode', { sessionId: 'acp-gone', modeId: 'plan' });
  await up.forwardRequest('session/set_config_option', {
    sessionId: 'acp-gone',
    configId: 'model',
    value: 'sonnet',
  });
  assert.deepEqual(await loadAnswer(up, reader, 'acp-gone'), {
    mode: 'plan',
    config: { model: 'sonnet' },
  });
});

test('a new thread opens on the mode and model it was created with', async () => {
  fakeDocker(twoThreadAdapter([]));
  const up = manager.upstream('s1');
  await up.ensureStarted();

  const created = await manager.createThread('s1', {
    options: { harness: 'claude', modeId: 'plan', config: { model: 'opus' } },
  });
  const reader = fakeHandle(1, null);
  up.attach(reader);
  const acpThreadId = await up.pin(reader, created.id);
  assert.deepEqual(await loadAnswer(up, reader, acpThreadId), {
    mode: 'plan',
    config: { model: 'opus' },
  });
});

test('a mode the adapter falls back from is shown as the one it fell back to', async () => {
  const modes = () => ({
    currentModeId: 'default',
    availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }],
  });
  const adapter: FakeAdapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/load') return { modes: modes() };
    if (msg.method === 'session/set_mode' && msg.params?.modeId === 'auto') {
      // Auto mode is not available to this account, and the adapter says so
      // before it answers.
      adapter.notify('session/update', {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
      });
      return {};
    }
    if (msg.method === 'session/set_mode') return new RpcError(-32603, 'no such mode');
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-gone');
  up.attach(reader);
  await up.ensureStarted();
  assert.equal((await loadAnswer(up, reader, 'acp-gone')).mode, 'default');
  assert.equal(thread('t1').mode_id, 'default');

  // A browser asking for it gets the same fallback, and the row records the
  // fallback rather than the ask. Otherwise the next restart asks again.
  await up.forwardRequest('session/set_mode', { sessionId: 'acp-gone', modeId: 'auto' });
  assert.equal((await loadAnswer(up, reader, 'acp-gone')).mode, 'default');
  assert.equal(thread('t1').mode_id, 'default');

  // A refused change leaves the mode where it was.
  await expect(
    up.forwardRequest('session/set_mode', { sessionId: 'acp-gone', modeId: 'plan' }),
  ).rejects.toThrow();
  assert.equal((await loadAnswer(up, reader, 'acp-gone')).mode, 'default');
});

test('a fork borrowing a transcript is told once that it is rebuilding', async () => {
  fakeDocker(forkingAdapter({ 'acp-kept': 'what was said before the fork' }));
  await manager.createThread('s1', { from: 't2' });
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, 'acp-branch-1');
  up.attach(reader);
  reader.told.length = 0;

  await up.forwardRequest(
    'session/load',
    {
      sessionId: 'acp-branch-1',
      cwd: '/workspace',
      mcpServers: [],
      // The fork's log does not hold this message, so the whole thread comes back.
      _meta: { boxes: { resumeFrom: 'm2' } },
    },
    reader,
  );

  // One answer, and the conversation the fork carries arrives behind it.
  assert.deepEqual(reader.replays, [
    { sessionId: 'acp-branch-1', resumed: false, truncated: false },
  ]);
  assert.equal(reader.told.length, 1);
});

test('a turn that finishes with nobody watching is announced, naming the thread', async () => {
  fakeDocker(plainAdapter());
  const up = manager.upstream('s1');
  await up.ensureStarted();

  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'go' }],
  });

  // The announcement does not come with the prompt's answer, because the answer ends the request and not the
  // agent's work.
  assert.deepEqual(announced, []);
  await expect.poll(() => announced.length, { timeout: 5000 }).toBe(1);
  assert.deepEqual(announced, [
    {
      kind: 'idle',
      boxId: 's1',
      boxName: 'test',
      // The dashboard's own id, so the notification can link to the thread.
      threadId: 't1',
      // The agent's title lands at the end of the turn, so the prompt names
      // the thread here, as in the box list.
      threadName: 'go',
      // No task was left running.
      background: false,
    },
  ]);
});

test('a turn that finishes in front of a browser is not announced', async () => {
  fakeDocker(plainAdapter());
  const up = manager.upstream('s1');
  await up.ensureStarted();
  up.attach(fakeHandle(1, 'acp-gone'));

  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'go' }],
  });
  // Long enough for the quiet window to have passed twice over.
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(announced, []);
});

test('a browser on another thread does not count as watching this one', async () => {
  fakeDocker(plainAdapter());
  const up = manager.upstream('s1');
  await up.ensureStarted();
  // The browser watches the box's other conversation, so this turn finished with nobody on it.
  up.attach(fakeHandle(1, 'acp-kept'));

  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'go' }],
  });
  await expect.poll(() => announced.length, { timeout: 5000 }).toBe(1);
  assert.deepEqual(
    announced.map((e) => [e.kind, e.threadId]),
    [['idle', 't1']],
  );
});

test('a queued permission request is announced as one', async () => {
  const adapter = plainAdapter();
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // Nobody is attached, so the request is queued rather than delivered.
  adapter.push(permissionFrame('acp-kept'));
  await expect.poll(() => announced.length).toBe(1);
  assert.deepEqual(announced[0], {
    kind: 'approval',
    boxId: 's1',
    boxName: 'test',
    threadId: 't2',
    threadName: 'Thread 2',
    background: false,
  });
});

test('a thread that asks again inside the hold window is announced once', async () => {
  const adapter = plainAdapter();
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  adapter.push(permissionFrame('acp-kept'));
  await expect.poll(() => announced.length).toBe(1);
  adapter.push(permissionFrame('acp-kept', 9001));
  await expect.poll(() => manager.pending.countForBox('s1')).toBe(2);

  // An agent asking in a loop is one trip back to that conversation, where
  // every question it has is waiting.
  assert.equal(announced.length, 1);
});

test('a tapped image block is logged without its base64 payload', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();
  setLogLevel('debug');

  const data = 'A'.repeat(100_000);
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-shot',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'image', mimeType: 'image/png', data } },
        // The terminal output in the `_meta` below also sits under `data`, and must stay.
        { type: 'terminal', terminalId: 'term-1' },
      ],
      _meta: { terminal_output: { terminal_id: 'term-1', data: 'ok 1\nok 2' } },
    },
  });

  // The line is JSON and the tapped message is a field in it, so what the
  // reader sees is the decoded payload rather than the line's own escaping.
  const tapped = (): string | undefined => {
    const line = written.find((l) => l.includes('tc-shot'));
    return line ? (JSON.parse(line) as { payload: string }).payload : undefined;
  };
  await expect.poll(tapped).toBeDefined();
  const logged = tapped()!;

  // The bytes are gone, their size is kept, and the line stays far below the
  // truncation.
  assert.ok(!logged.includes(data.slice(0, 200)), 'the payload is not in the log');
  assert.ok(logged.includes('[100000 base64 chars omitted]'), 'its size is');
  assert.ok(logged.includes('image/png'), 'and so is its type');
  assert.ok(logged.length < 2000, `the line stays small (${logged.length})`);
  // The terminal output under the same key survived.
  assert.ok(logged.includes('ok 1\\nok 2'), "a terminal's output is untouched");
  assert.ok(logged.includes('tool_call_update'), 'and the update it belongs to');
});

test('nothing is tapped unless the log level asks for it', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/new') return { sessionId: 'acp-fresh' };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // At the default level the tap returns before it serializes the message.
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-quiet', status: 'completed' },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(
    written.some((line) => line.includes('tc-quiet')),
    false,
  );
});

test('work the agent leaves running in the background holds the reaper off', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, false);

  // The turn backgrounds a command and ends. No browser is attached, no turn
  // runs and no task is announced. Only the shell in the process table shows
  // the work.
  processes = [
    ...processes,
    ['200', '100', "/bin/bash -c source ~/.claude/shell-snapshots/s.sh && eval 'npm run build'"],
  ];
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, true);

  // The build ends without any event, and the next reading finds the box
  // idle.
  processes = processes.filter((p) => p[0] !== '200');
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, false);
});

/**
 * The shell a tool call runs in, as the harness wraps one.
 *
 * @param command The command the agent runs.
 * @param token The random part of the name of the cwd file.
 * @returns The command line of the shell.
 */
function shell(command: string, token = 'cfec'): string {
  return (
    `/bin/bash -c source ~/.claude/shell-snapshots/s.sh 2>/dev/null || true && ` +
    `eval '${command}' < /dev/null && pwd -P >| /tmp/claude-${token}-cwd`
  );
}

/**
 * An `async_task_spawned`, as either adapter sends one.
 *
 * @param acpThreadId The thread of the task.
 * @param id The adapter's id for the task.
 * @param name The command of the task.
 * @returns The params of the `session/update` notification.
 */
function taskSpawned(acpThreadId: string, id: string, name: string): unknown {
  return {
    sessionId: acpThreadId,
    update: {
      sessionUpdate: 'async_task_spawned',
      asyncTaskId: id,
      name,
      taskType: 'shell',
      canStop: true,
      showInTranscript: true,
    },
  };
}

test('a task the adapter announces belongs to the thread it names', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);

  adapter.notify('session/update', taskSpawned('acp-gone', 'task-1', 'npm run build'));

  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(1);
  assert.deepEqual(up.threadState('acp-gone').background, [
    {
      id: 'task-1',
      command: 'npm run build',
      kind: 'shell',
      stoppable: true,
      startedAt: up.threadState('acp-gone').background[0]!.startedAt,
    },
  ]);
  // The other conversation of the same box is told nothing.
  assert.deepEqual(up.threadState('acp-kept').background, []);
  // The watching browser is told without asking.
  const told = watcher.told.filter((params) =>
    Array.isArray((params as TurnStateParams).background),
  ) as TurnStateParams[];
  assert.deepEqual(
    told.at(-1)?.background.map((task) => task.command),
    ['npm run build'],
  );
});

test('a task that ends takes its own bar away', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);

  adapter.notify('session/update', taskSpawned('acp-gone', 'task-1', 'npm run build'));
  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(1);

  // A running state changes nothing.
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: { sessionUpdate: 'async_task_state_update', asyncTaskId: 'task-1', state: 'running' },
  });
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: { sessionUpdate: 'async_task_state_update', asyncTaskId: 'task-1', state: 'completed' },
  });
  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(0);
  const told = watcher.told.filter((params) =>
    Array.isArray((params as TurnStateParams).background),
  ) as TurnStateParams[];
  assert.deepEqual(told.at(-1)?.background, []);
});

test('an adapter that dies drops its tasks and re-sends the threads it had', async () => {
  // The adapters do not announce the tasks of a dead process again.
  let live!: FakeAdapter;
  fakeDocker(() => {
    live = new FakeAdapter((msg) => {
      if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
      return {};
    });
    return live;
  });

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);
  live.notify('session/update', taskSpawned('acp-gone', 'task-1', 'npm run build'));
  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(1);

  live.destroy();
  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(0);
  const told = watcher.told.filter((params) =>
    Array.isArray((params as TurnStateParams).background),
  ) as TurnStateParams[];
  assert.deepEqual(told.at(-1)?.background, []);
});

test('the box list says which thread is holding the box awake', async () => {
  // The box is busy, and this thread is the one running something.
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  adapter.notify('session/update', taskSpawned('acp-gone', 'task-1', 'npm run build'));
  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(1);
  processes = [...processes, ['200', '100', shell('npm run build')]];
  await up.refreshBackgroundForTests();

  const [box] = await manager.list(null);
  assert.equal(box?.backgroundBusy, true);
  assert.deepEqual(
    box?.threads.map((t) => [t.id, t.backgroundBusy]),
    [
      ['t1', true],
      ['t2', false],
    ],
  );
});

test('a box busy with work no thread claims is still busy', async () => {
  // Every adapter restart can leave this behind. Reading it as idle would
  // suspend the build.
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  processes = [...processes, ['200', '100', shell('npm run build')]];
  await up.refreshBackgroundForTests();

  const [box] = await manager.list(null);
  assert.equal(box?.backgroundBusy, true);
  assert.deepEqual(
    box?.threads.map((t) => t.backgroundBusy),
    [false, false],
  );
});

test('a box nobody has opened is idle, so the reaper can have it', async () => {
  // The orchestrator starts an adapter only when a thread needs it, so an untouched running box runs only the
  // entrypoint.
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);
  processes = [
    ['1', '0', '/sbin/docker-init -- /usr/local/bin/entrypoint.sh'],
    ['7', '1', 'sleep infinity'],
  ];

  const up = manager.upstream('s1');
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, false);
});

test('a box that is not up has nothing running in it, and says so', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  processes = [...processes, ['200', '100', shell('npm run build')]];
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, true);

  containerRunning = false;
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, false);
  const [box] = await manager.list(null);
  assert.equal(box?.backgroundBusy, false);
});

test('stopping a box stops it claiming work, without waiting for a reading', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  processes = [...processes, ['200', '100', shell('npm run build')]];
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, true);

  // The box is going away, so the answer is known without a reading.
  up.stop();
  assert.equal(up.backgroundActive, false);
});

test('stopping one task names it to the adapter that is running it', async () => {
  /** Every stop the adapter was sent, in order. */
  const stops: unknown[] = [];
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === '_session/async_task/stop') {
      stops.push(msg.params);
      return { stopped: true };
    }
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  adapter.notify('session/update', taskSpawned('acp-gone', 'task-1', 'npm run build'));
  adapter.notify('session/update', taskSpawned('acp-gone', 'task-2', 'npm run watch'));
  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(2);

  // The adapter gets the task id it announced, on the connection that holds
  // the conversation.
  assert.equal(await up.stopBackgroundWork('acp-gone', 'task-2'), 1);
  assert.deepEqual(stops, [{ sessionId: 'acp-gone', asyncTaskId: 'task-2' }]);
  // The orchestrator signals nothing in the box, because the adapter stops what it started.
  assert.deepEqual(killed, []);
  assert.deepEqual(
    up.threadState('acp-gone').background.map((task) => task.id),
    ['task-1'],
  );
});

test('a stop with no task named stops everything that thread is running', async () => {
  const stops: string[] = [];
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === '_session/async_task/stop') {
      stops.push(String(msg.params?.asyncTaskId));
      return { stopped: true };
    }
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  adapter.notify('session/update', taskSpawned('acp-gone', 'task-1', 'npm run build'));
  adapter.notify('session/update', taskSpawned('acp-kept', 'task-2', 'npm run watch'));
  await expect.poll(() => up.threadState('acp-kept').background.length).toBe(1);

  assert.equal(await up.stopBackgroundWork('acp-gone'), 1);
  // Only that conversation's, never another's.
  assert.deepEqual(stops, ['task-1']);
  assert.deepEqual(up.threadState('acp-gone').background, []);
  assert.equal(up.threadState('acp-kept').background.length, 1);
});

test('a task that was already over is taken off the bar anyway', async () => {
  // The adapter answers `stopped: false` for a task that finished before the
  // stop. No state update is coming for it.
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === '_session/async_task/stop') return { stopped: false };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);
  adapter.notify('session/update', taskSpawned('acp-gone', 'task-1', 'npm run build'));
  await expect.poll(() => up.threadState('acp-gone').background.length).toBe(1);

  assert.equal(await up.stopBackgroundWork('acp-gone', 'task-1'), 0);
  assert.deepEqual(up.threadState('acp-gone').background, []);
  const told = watcher.told.filter((params) =>
    Array.isArray((params as TurnStateParams).background),
  ) as TurnStateParams[];
  assert.deepEqual(told.at(-1)?.background, []);
});

test("a stop goes to the thread's own adapter, and reaches no other", async () => {
  // Two adapters over one checkout, each running tasks of its own.
  seedThread('t3', 'codex', 'cx-1', 3);
  const seen: string[] = [];
  const stops = (msg: Rpc): unknown =>
    msg.method === '_session/async_task/stop' ? { stopped: true } : undefined;
  /** The Codex adapter as it was spawned, so the test can talk as it. */
  let codex!: FakeAdapter;
  const spawnCodex = harnessAdapter(seen, 'codex', stops);
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude', stops),
    'codex-acp': () => (codex = spawnCodex()),
  });

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const handle = fakeHandle(1, null);
  up.attach(handle);
  await up.pin(handle, 't3');

  // A Codex task arrives on the Codex connection and leaves the bar of the Claude thread untouched.
  codex.notify('session/update', taskSpawned('cx-1', 'cx-task', 'npm run watch'));
  await expect.poll(() => up.threadState('cx-1').background.length).toBe(1);
  assert.deepEqual(up.threadState('acp-gone').background, []);

  seen.length = 0;
  assert.equal(await up.stopBackgroundWork('cx-1', 'cx-task'), 1);
  assert.deepEqual(seen, ['codex _session/async_task/stop cx-1']);
  assert.deepEqual(up.threadState('cx-1').background, []);
});

test('the box-level stop kills everything the box is running, leaves first', async () => {
  // The stop is for work that no task claims. After a respawn the bars are empty while the build still runs, and
  // only a signal can reach the work.
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();

  processes = [
    ['1', '0', '/sbin/docker-init -- /usr/local/bin/entrypoint.sh'],
    ['7', '1', 'sleep infinity'],
    ['12', '1', 'node /usr/local/bin/claude-agent-acp'],
    ['13', '12', 'claude --output-format stream-json --session-id=acp-gone'],
    ['14', '13', shell('npm run build')],
    ['15', '14', 'node .../vite build'],
    // The tree of the other harness in the same box, with its adapter, the app-server it drives, and a shell it
    // backgrounded.
    ['20', '1', 'node /usr/local/bin/codex-acp'],
    ['21', '20', 'codex app-server'],
    ['22', '21', 'bash -lc npm run watch'],
    // And the reading's own `ps`, which must never be one of the answers.
    ['30', '1', 'ps -eo pid,ppid,etimes,args'],
  ];

  assert.equal(await up.stopBoxWork(), 3);
  // Leaves first. The adapters, the agents and the entrypoint are not
  // signalled.
  assert.deepEqual(killed, [['-TERM', '15', '14', '22']]);
});

test('a box-level stop over an empty box signals nothing', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  processes = [
    ['1', '0', '/sbin/docker-init -- /usr/local/bin/entrypoint.sh'],
    ['7', '1', 'sleep infinity'],
  ];
  assert.equal(await up.stopBoxWork(), 0);
  assert.deepEqual(killed, []);
});

test('a prompt held open for background work is not the agent still talking', async () => {
  // The adapter holds the prompt's result until the work the turn started
  // settles, so the request stays open after the agent has stopped.
  let finish!: (result: unknown) => void;
  const held = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/prompt') return held;
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);

  const prompt = up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'build it' }],
  });
  // The forwarded prompt marks the agent as working before its first token.
  // Polled, because forwarding first awaits the connection.
  await expect.poll(() => up.threadState('acp-gone').speaking).toBe(true);

  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Started the build. I will report back.' },
    },
  });
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'toolu_1',
      title: 'npm run build',
      status: 'in_progress',
      rawInput: { command: 'npm run build', run_in_background: true },
      _meta: { claudeCode: { toolName: 'Bash' } },
    },
  });
  // The adapter reports the end of the cycle also while it holds the prompt open.
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'usage_update',
      used: 41_000,
      size: 200_000,
      cost: { amount: 0.42, currency: 'USD' },
    },
  });

  // Then the agent stops, and the request stays open.
  await expect.poll(() => up.threadState('acp-gone').speaking, { timeout: 5000 }).toBe(false);
  const state = up.threadState('acp-gone');
  assert.equal(state.active, true);
  // No task was announced, so the thread has nothing in the background.
  assert.deepEqual(state.background, []);

  // The browser watching was told all of it, without asking.
  const told = watcher.told.filter(
    (params) => typeof (params as { speaking?: unknown }).speaking === 'boolean',
  ) as TurnStateParams[];
  assert.equal(told.at(-1)?.speaking, false);
  assert.deepEqual(told.at(-1)?.background, []);
  // Nobody was notified, because a browser watches this thread.
  assert.deepEqual(announced, []);

  finish({ stopReason: 'end_turn' });
  await prompt;
});

test('a prompt that returns ends a turn that left a tool call open', async () => {
  let finish!: (result: unknown) => void;
  const held = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/prompt') return held;
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);

  const prompt = up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'run the tests' }],
  });
  await expect.poll(() => up.threadState('acp-gone').speaking).toBe(true);

  // The call gets no final status, and the turn sends no end-of-cycle update.
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'toolu_1',
      title: 'npm test',
      status: 'in_progress',
      _meta: { claudeCode: { toolName: 'Bash' } },
    },
  });
  // A request and its answer pass the adapter after the update, so the gateway has read the update.
  await up.forwardRequest('session/set_mode', { sessionId: 'acp-gone', modeId: 'default' });

  finish({ stopReason: 'end_turn' });
  await prompt;
  assert.equal(up.threadState('acp-gone').speaking, false);
  const told = watcher.told.filter(
    (params) => typeof (params as { speaking?: unknown }).speaking === 'boolean',
  ) as TurnStateParams[];
  assert.equal(told.at(-1)?.speaking, false);
});

test("the adapter's own end-of-cycle update ends the turn without waiting", async () => {
  const adapter = new FakeAdapter((msg) =>
    msg.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} } : {},
  );
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);

  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'here you go' },
    },
  });
  await expect.poll(() => up.threadState('acp-gone').speaking).toBe(true);

  // The usage_update sent while a message streams carries no cost.
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: { sessionUpdate: 'usage_update', used: 12_000, size: 200_000 },
  });
  assert.equal(up.threadState('acp-gone').speaking, true);

  // The usage_update at the end of a cycle carries a cost, and stops the
  // thread without the quiet window.
  adapter.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'usage_update',
      used: 12_400,
      size: 200_000,
      cost: { amount: 0.03, currency: 'USD' },
    },
  });
  await expect.poll(() => up.threadState('acp-gone').speaking).toBe(false);
});

test('a replayed transcript is history, not work to wait for', async () => {
  // The adapter re-sends the thread on load. The replay includes a command
  // backgrounded in an earlier life of the container, which no longer runs.
  const adapter: FakeAdapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    if (msg.method === 'session/load') {
      adapter.notify('session/update', {
        sessionId: 'acp-gone',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'toolu_old',
          title: 'npm run build',
          status: 'completed',
          rawInput: { command: 'npm run build', run_in_background: true },
          _meta: { claudeCode: { toolName: 'Bash' } },
        },
      });
    }
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, false);
});

test('a box the gateway has not read yet is not a box known to be empty', async () => {
  // The reaper meets this on its first sweep after every restart. It must
  // keep a box it has no answer for.
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  assert.equal(up.backgroundActive, null);
  await up.refreshBackgroundForTests();
  assert.equal(up.backgroundActive, false);
});

test('a start that is stopped under it gives up quietly', async () => {
  // A spawn retries with backoff waits of four seconds in total, and a box
  // can be stopped inside that window. The retries then give up without
  // setting an error status.
  let attempts = 0;
  const up = manager.upstream('s1');
  fakeDocker(() => {
    attempts += 1;
    // The box is stopped while the first attempt is in flight.
    up.stop();
    throw new Error('no adapter in this box');
  });

  await up.ensureStarted();

  assert.equal(attempts, 1);
  const row = db.prepare('SELECT status FROM boxes WHERE id = ?').get('s1') as {
    status: string;
  };
  assert.equal(row.status, 'running');
});

test('a queued question is failed when the adapter exec exits', async () => {
  // The adapter that asked is gone, so no answer can reach it.
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // Nobody is watching the thread that asked, so it queues.
  adapter.push(permissionFrame('acp-gone'));
  await expect.poll(() => manager.pending.countForBox('s1')).toBe(1);

  // The adapter dies on its own, and the box stays up because nobody stopped it.
  adapter.push(null);

  await expect.poll(() => manager.pending.countForBox('s1')).toBe(0);
});

test('a thread whose load was cut short is heard from again after the restart', async () => {
  // A count per thread marks the updates of a load as a replay. A count left
  // from a connection that is gone would mark every later update as replay.
  const adapters: FakeAdapter[] = [];
  let answerLoads = false;
  fakeDocker(() => {
    const adapter: FakeAdapter = new FakeAdapter((msg) => {
      if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
      if (msg.method === 'session/load' && !answerLoads) return new Promise(() => {});
      return {};
    });
    adapters.push(adapter);
    return adapter;
  });

  const up = manager.upstream('s1');
  const stranded = up.ensureStarted();
  await expect.poll(() => adapters[0]?.seen.includes('session/load') ?? false).toBe(true);

  // The box is stopped with the load still open, and comes back up.
  up.stop();
  await stranded;
  answerLoads = true;
  await up.ensureStarted();

  adapters.at(-1)?.notify('session/update', {
    sessionId: 'acp-gone',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
  });

  await expect.poll(() => up.speakingThreads).toEqual(['acp-gone']);
});

/**
 * Adds a thread of any harness to the seeded box, last active a minute ago.
 *
 * @param id The thread id.
 * @param harness The harness of the thread.
 * @param acp The adapter's id for the thread, or null.
 * @param ordinal The ordinal of the thread.
 */
function seedThread(id: string, harness: string, acp: string | null, ordinal: number): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO threads (id, box_id, harness, acp_session_id, title, ordinal,
       created_at, last_active_at)
     VALUES (?, 's1', ?, ?, NULL, ?, ?, ?)`,
  ).run(id, harness, acp, ordinal, now, now - 60_000);
}

/**
 * A stand-in for one harness that records every request it was sent.
 *
 * @param seen Receives each request as the tag, the method and the thread.
 * @param tag The name of the stand-in in `seen` and in its initialize answer.
 * @param answers Answers that replace the ordinary ones, so a test gives only the answers it cares about, such as
 *   the conversation an adapter mints or the refusal it gives. Undefined keeps the ordinary answer.
 * @returns The function that spawns a stand-in.
 */
function harnessAdapter(
  seen: string[],
  tag: string,
  answers: (msg: Rpc) => unknown = () => undefined,
): () => FakeAdapter {
  return () =>
    new FakeAdapter((msg) => {
      const session = String(msg.params?.sessionId ?? '');
      const answer = answers(msg);
      if (answer !== undefined) {
        seen.push(`${tag} ${String(msg.method)} ${session}`.trim());
        return answer;
      }
      if (msg.method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { fork: {} } },
          _meta: { adapter: tag },
        };
      }
      seen.push(`${tag} ${String(msg.method)} ${session}`.trim());
      if (msg.method === 'session/new') return { sessionId: `${tag}-minted` };
      if (msg.method === 'session/fork') return { sessionId: `${tag}-branch` };
      return {};
    });
}

test('only the harness that asks for a _meta is sent one', async () => {
  // Claude's adapter lays `_meta.claudeCode.options` over the options it
  // hands the Agent SDK. The Codex harness defines no thread `_meta`.
  seedThread('t3', 'codex', 'cx-1', 3);
  const meta: Array<{ harness: string; method: string; meta: unknown }> = [];
  const record =
    (harness: string) =>
    (msg: Rpc): unknown => {
      if (msg.method?.startsWith('session/') && msg.method !== 'session/prompt') {
        meta.push({
          harness,
          method: msg.method,
          meta: (msg.params as { _meta?: unknown } | undefined)?._meta,
        });
      }
      return undefined;
    };
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude', record('claude')),
    'codex-acp': harnessAdapter(seen, 'codex', record('codex')),
  });

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const handle = fakeHandle(1, null);
  up.attach(handle);
  await up.pin(handle, 't3');

  assert.ok(meta.some((call) => call.harness === 'claude'));
  assert.ok(meta.some((call) => call.harness === 'codex'));
  for (const call of meta) {
    if (call.harness === 'claude') {
      assert.deepEqual(call.meta, {
        claudeCode: {
          options: {
            model: 'fable',
            thinking: { type: 'enabled', budgetTokens: 10_000, display: 'summarized' },
          },
        },
      });
    } else {
      assert.equal(call.meta, undefined, `${call.method} carried a _meta to Codex`);
    }
  }
});

test('each thread is served by its own harness, and only its own is started', async () => {
  seedThread('t3', 'codex', 'cx-1', 3);
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude'),
    'codex-acp': harnessAdapter(seen, 'codex'),
  });

  const up = manager.upstream('s1');
  await up.ensureStarted();

  // A box whose only open thread is Claude's never starts the other adapter.
  assert.deepEqual(spawned, ['claude-agent-acp']);
  assert.deepEqual(seen, ['claude session/load acp-gone']);

  // Opening the Codex thread is what starts its adapter, and it loads that
  // thread and nothing of the other harness's.
  seen.length = 0;
  const handle = fakeHandle(1, null);
  up.attach(handle);
  assert.equal(await up.pin(handle, 't3'), 'cx-1');
  assert.deepEqual(spawned, ['claude-agent-acp', 'codex-acp']);
  assert.deepEqual(seen, ['codex session/load cx-1']);

  // A prompt goes to the adapter holding the conversation it names.
  seen.length = 0;
  await up.forwardRequest('session/prompt', {
    sessionId: 'cx-1',
    prompt: [{ type: 'text', text: 'what does this repo do' }],
  });
  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'and refactor it' }],
  });
  assert.deepEqual(seen, ['codex session/prompt cx-1', 'claude session/prompt acp-gone']);
  // Each turn was recorded against its own thread, whichever adapter ran it.
  assert.equal(thread('t3').title, 'what does this repo do');
  assert.equal(thread('t1').title, 'and refactor it');
});

test('initialize is answered by the adapter holding the thread that asked', async () => {
  seedThread('t3', 'codex', 'cx-1', 3);
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude'),
    // The Codex adapter advertises different capabilities.
    'codex-acp': () =>
      new FakeAdapter((msg) =>
        msg.method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: {}, _meta: { adapter: 'codex' } }
          : {},
      ),
  });

  const up = manager.upstream('s1');
  const claude = fakeHandle(1, null);
  const codex = fakeHandle(2, null);
  up.attach(claude);
  up.attach(codex);
  await up.pin(claude, 't1');
  await up.pin(codex, 't3');

  assert.deepEqual(up.initializeFor('acp-gone'), {
    protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { fork: {} } },
    _meta: { adapter: 'claude' },
  });
  assert.deepEqual(up.initializeFor('cx-1'), {
    protocolVersion: 1,
    agentCapabilities: {},
    _meta: { adapter: 'codex' },
  });
  // So the fork button is offered on one thread and not on the other, in the
  // same box.
  assert.deepEqual(
    (await manager.detail('s1')).threads.map((t) => [t.harness, t.canFork]),
    [
      ['claude', true],
      ['claude', true],
      ['codex', false],
    ],
  );
});

test('an adapter that will not start costs the box only its own threads', async () => {
  seedThread('t3', 'codex', 'cx-1', 3);
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude'),
    // The stand-in throws on every message, so no handshake succeeds.
    'codex-acp': () =>
      new FakeAdapter(() => {
        throw new Error('codex-acp: not installed in this image');
      }),
  });

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const handle = fakeHandle(1, null);
  up.attach(handle);

  // Three attempts and then the box is in error, because a thread of
  // this box cannot be opened at all.
  await assert.rejects(() => up.pin(handle, 't3'));
  assert.deepEqual(
    spawned.filter((cmd) => cmd === 'codex-acp'),
    ['codex-acp', 'codex-acp', 'codex-acp'],
  );

  // The other adapter is untouched. Its conversation is still up, and a prompt on it runs.
  seen.length = 0;
  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'carry on' }],
  });
  assert.deepEqual(seen, ['claude session/prompt acp-gone']);
  assert.equal(up.initializeFor('acp-gone') !== null, true);
  assert.equal(up.initializeFor('cx-1'), null);
}, 20_000); // Two backoffs of one and three seconds come between the three attempts.

test('an adapter with no credential is not retried, and is kept up', async () => {
  seedThread('t3', 'codex', 'cx-1', 3);
  const seen: string[] = [];
  const refuse = (msg: Rpc): unknown =>
    msg.method?.startsWith('session/')
      ? new RpcError(-32000, 'Authentication required: no account is logged in')
      : undefined;
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude'),
    'codex-acp': harnessAdapter(seen, 'codex', refuse),
  });

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const handle = fakeHandle(1, null);
  up.attach(handle);

  // The log must name the credential a person has to enter on the settings
  // page.
  const logged: string[] = [];
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      logged.push(String(chunk));
      return true;
    });

  await assert.rejects(
    () => up.pin(handle, 't3'),
    // The request fails with the adapter's own sentence, which names what is
    // missing.
    (err: Error) => err.message.startsWith('Authentication required'),
  );
  stderr.mockRestore();
  const complaint = logged.find((line) => line.includes('no credential to run under'));
  assert.ok(complaint, `nothing was logged about the missing credential: ${logged.join('')}`);
  // `codex` is the harness, and `openai` is the credential row to fill in.
  assert.match(complaint, /"credential":"openai"/);

  // Spawned once, because a retry cannot supply a credential.
  assert.deepEqual(
    spawned.filter((cmd) => cmd === 'codex-acp'),
    ['codex-acp'],
  );
  // The box is not in error. It runs, and the other harness works.
  const box = db.prepare('SELECT status FROM boxes WHERE id = ?').get('s1') as {
    status: string;
  };
  assert.equal(box.status, 'running');
  // The connection stays up, so the next attempt is a request rather than a
  // spawn. The adapter picks up a credential entered meanwhile.
  seen.length = 0;
  await assert.rejects(() => up.pin(handle, 't3'));
  assert.deepEqual(
    spawned.filter((cmd) => cmd === 'codex-acp'),
    ['codex-acp'],
  );
  assert.ok(seen.some((line) => line.startsWith('codex session/')));
});

/**
 * An adapter that offers three settings and echoes the mode as one of them,
 * which is what both real ones do.
 *
 * Every spawn starts a thread on `opus` at `low` effort in `default` mode, so
 * what a test reads back is where the orchestrator put it rather than where
 * the adapter happened to be.
 *
 * @param asked Receives each mode and setting the adapter is asked for.
 * @returns The function that spawns a stand-in.
 */
function configurableAdapter(asked: string[]): () => FakeAdapter {
  const state = (): Record<string, unknown> => ({
    modes: {
      currentModeId: 'default',
      availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }],
    },
    configOptions: [
      // The mode, echoed as a config option. It is never in the config map and never replayed from it, because the
      // mode goes through `session/set_mode` and `mode_id`.
      {
        id: 'mode',
        category: 'mode',
        currentValue: 'default',
        options: [{ value: 'default' }, { value: 'auto' }, { value: 'plan' }],
      },
      {
        id: 'model',
        category: 'model',
        currentValue: 'opus',
        options: [{ value: 'opus' }, { value: 'sonnet' }],
      },
      {
        id: 'effort',
        category: 'thought_level',
        currentValue: 'low',
        options: [{ value: 'low' }, { value: 'high' }],
      },
    ],
  });
  return () =>
    new FakeAdapter((msg) => {
      if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
      if (msg.method === 'session/new') return { sessionId: 'acp-gone', ...state() };
      if (msg.method === 'session/load') return state();
      if (msg.method === 'session/set_mode') {
        asked.push(`mode ${String(msg.params?.modeId)}`);
        return {};
      }
      if (msg.method === 'session/set_config_option') {
        const id = String(msg.params?.configId);
        const value = String(msg.params?.value);
        asked.push(`${id} ${value}`);
        // Both adapters answer with the whole list. The gateway records the value from the list, which is the
        // value the adapter settled on.
        const answer = state();
        const options = answer.configOptions as Array<Record<string, unknown>>;
        for (const option of options) if (option.id === id) option.currentValue = value;
        return answer;
      }
      return {};
    });
}

test('a respawn puts a thread back on every setting it was left with', async () => {
  // The row of an hour-old thread holds a mode, a model and an effort level.
  db.prepare(
    `UPDATE threads SET mode_id = 'plan', config = '{"model":"sonnet","effort":"high"}'
      WHERE id = ?`,
  ).run('t1');
  const asked: string[] = [];
  fakeDocker(configurableAdapter(asked));

  await manager.upstream('s1').ensureStarted();

  // One request per entry whose value differs, the mode through its own
  // method, and none for the option that echoes the mode.
  assert.deepEqual(asked, ['mode plan', 'model sonnet', 'effort high']);
});

test('a setting changed through the gateway is recorded, and the mode is not', async () => {
  const asked: string[] = [];
  fakeDocker(configurableAdapter(asked));
  const up = manager.upstream('s1');
  await up.ensureStarted();

  await up.forwardRequest('session/set_config_option', {
    sessionId: 'acp-gone',
    configId: 'effort',
    value: 'high',
  });
  // The gateway merges the adapter's answer over the row. The thread was already on opus, the default of its
  // harness.
  assert.deepEqual(JSON.parse(String(thread('t1').config)), {
    model: 'opus',
    effort: 'high',
  });

  // The mode is recorded in `mode_id` only, never in the config map.
  await up.forwardRequest('session/set_mode', { sessionId: 'acp-gone', modeId: 'auto' });
  assert.equal(thread('t1').mode_id, 'auto');
  assert.deepEqual(JSON.parse(String(thread('t1').config)), {
    model: 'opus',
    effort: 'high',
  });

  // And the whole of it survives the adapter going away and coming back.
  asked.length = 0;
  up.stop();
  await up.ensureStarted();
  assert.deepEqual(asked, ['mode auto', 'effort high']);
});

test('a setting the adapter reports on its own is recorded, the mode excluded', async () => {
  const asked: string[] = [];
  const adapter = configurableAdapter(asked);
  let live: FakeAdapter | null = null;
  fakeDocker(() => {
    live = adapter();
    return live;
  });
  const up = manager.upstream('s1');
  await up.ensureStarted();

  // A slash command or an accepted plan changes things on the adapter's own
  // initiative, and this is how it says so.
  live!.notify('session/update', {
    sessionId: 'acp-gone',
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [
        { id: 'mode', category: 'mode', currentValue: 'plan' },
        { id: 'model', category: 'model', currentValue: 'sonnet' },
        { id: 'effort', category: 'thought_level', currentValue: 'high' },
      ],
    },
  });

  await expect.poll(() => thread('t1').config).toBe('{"model":"sonnet","effort":"high"}');
  // The mode in the same message is skipped, because it is not a setting.
  assert.equal(thread('t1').mode_id, null);
});

test('a thread is created on the harness and settings it was asked for', async () => {
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude'),
    'codex-acp': harnessAdapter(seen, 'codex'),
  });

  const created = await manager.createThread('s1', {
    options: { harness: 'codex', modeId: 'read-only', config: { model: 'gpt-5.6-codex' } },
  });

  assert.equal(created.harness, 'codex');
  assert.equal(created.modeId, 'read-only');
  assert.deepEqual(created.config, { model: 'gpt-5.6-codex' });
  // Minted by the adapter of its own harness, which is the one that was
  // started for it.
  assert.equal(created.acpSessionId, 'codex-minted');
  assert.deepEqual(spawned, ['codex-acp']);

  // A fork of it stays on that harness whatever the body says, because only
  // the adapter that wrote a transcript can load it back.
  const forked = await manager.createThread('s1', {
    from: created.id,
    options: { harness: 'claude' },
  });
  assert.equal(forked.harness, 'codex');
  assert.equal(forked.acpSessionId, 'codex-branch');
  assert.deepEqual(forked.config, { model: 'gpt-5.6-codex' });
  assert.deepEqual(spawned, ['codex-acp']);
});

test('a thread for a harness with no credential is still created', async () => {
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude'),
    'codex-acp': harnessAdapter(seen, 'codex', (msg) =>
      msg.method?.startsWith('session/')
        ? new RpcError(-32000, 'Authentication required: no account is logged in')
        : undefined,
    ),
  });

  // The API does not check credentials. A thread whose adapter refuses is a
  // row without a conversation, which a pin brings up once a credential
  // exists.
  const created = await manager.createThread('s1', { options: { harness: 'codex' } });
  assert.equal(created.harness, 'codex');
  assert.equal(created.acpSessionId, null);
  assert.equal(manager.threads('s1').length, 3);
});

test('what an adapter advertises is cached against its harness', async () => {
  const asked: string[] = [];
  fakeDocker(configurableAdapter(asked));
  await manager.upstream('s1').ensureStarted();

  const cached = readHarnessCatalog(db, 'claude');
  assert.deepEqual(cached?.modes?.availableModes, [
    { id: 'default' },
    { id: 'auto' },
    { id: 'plan' },
  ]);
  assert.deepEqual(
    cached?.configOptions.map((option) => option.id),
    ['mode', 'model', 'effort'],
  );
  // Only the harness that answered. Nothing starts an adapter to fill this.
  assert.equal(readHarnessCatalog(db, 'codex'), null);
});

test('pinning to the thread a spawn already brought back does not replay it twice', async () => {
  // The first browser on a stopped box starts the adapter with its pin, and
  // the adapter brings back the box's latest thread on its way up.
  const loads: string[] = [];
  fakeDocker(
    () =>
      new FakeAdapter((msg) => {
        if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
        if (msg.method === 'session/load') {
          loads.push(String(msg.params?.sessionId));
          return {};
        }
        return {};
      }),
  );

  const up = manager.upstream('s1');
  const handle = fakeHandle(1, null);
  up.attach(handle);
  assert.equal(await up.pin(handle, 't1'), 'acp-gone');
  assert.deepEqual(loads, ['acp-gone']);
});

/**
 * Stores MCP servers in the global set, and gives them to the box s1, as its
 * last start would have stored them.
 *
 * @param servers The servers.
 */
function boxMcpServers(servers: AgentMcpServer[]): void {
  const id = agents.globalId('');
  for (const server of servers) agents.putMcpServer('', id, server);
  db.prepare("UPDATE boxes SET mcp_servers = ? WHERE id = 's1'").run(
    JSON.stringify(agents.mcpSnapshot('', [])),
  );
}

test('each session call carries the MCP servers of the box, with the placeholder of the secret', async () => {
  const secret = 'Bearer mcp-0123456789abcdef0123456789';
  boxMcpServers([
    {
      name: 'docs',
      url: 'https://mcp.example.com/mcp',
      auth: 'headers',
      headers: [
        { name: 'Authorization', value: secret, secret: true },
        { name: 'X-Tenant', value: 'engineering', secret: false },
      ],
    },
  ]);
  const placeholder = mcpSecrets.get(agents.globalId(''), 'docs', 'authorization')?.placeholder;
  const sent: Array<{ method: string; session: unknown; mcpServers: unknown }> = [];
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude', (msg) => {
      if (msg.method?.startsWith('session/') && msg.params?.mcpServers) {
        sent.push({
          method: msg.method,
          session: msg.params.sessionId,
          mcpServers: msg.params.mcpServers,
        });
      }
      return undefined;
    }),
  });

  const created = await manager.createThread('s1', undefined);
  await manager.createThread('s1', { from: created.id });

  const expected = [
    {
      type: 'http',
      name: 'docs',
      url: 'https://mcp.example.com/mcp',
      headers: [
        { name: 'Authorization', value: placeholder },
        { name: 'X-Tenant', value: 'engineering' },
      ],
    },
  ];
  // The fork of Claude gets a load right after it, which makes it live.
  assert.deepEqual(
    sent.map((call) => [call.method, call.session]),
    [
      ['session/new', undefined],
      ['session/fork', 'claude-minted'],
      ['session/load', 'claude-branch'],
    ],
  );
  for (const call of sent) assert.deepEqual(call.mcpServers, expected);
  assert.ok(!JSON.stringify(sent).includes(secret));
});

test('a Codex fork gets no load after it', async () => {
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude'),
    'codex-acp': harnessAdapter(seen, 'codex'),
  });

  const created = await manager.createThread('s1', { options: { harness: 'codex' } });
  seen.length = 0;
  await manager.createThread('s1', { from: created.id });

  assert.deepEqual(
    seen.filter((line) => !line.includes('set_')),
    ['codex session/fork codex-minted'],
  );
});

test('an MCP server without a stored secret is left out', async () => {
  boxMcpServers([
    { name: 'docs', url: 'https://mcp.example.com/mcp', auth: 'oauth', headers: [] },
    { name: 'open', url: 'https://open.example.com/mcp', auth: 'none', headers: [] },
  ]);
  const sent: unknown[] = [];
  const seen: string[] = [];
  fakeDocker({
    'claude-agent-acp': harnessAdapter(seen, 'claude', (msg) => {
      if (msg.method === 'session/new') sent.push(msg.params?.mcpServers);
      return undefined;
    }),
  });

  await manager.createThread('s1', undefined);

  assert.deepEqual(sent, [
    [{ type: 'http', name: 'open', url: 'https://open.example.com/mcp', headers: [] }],
  ]);
  assert.ok(written.some((line) => line.includes('left out an MCP server')));
});

/**
 * A `subagent_spawned`, as either adapter sends one for a client with native sub agent sessions.
 *
 * @param acpSessionId The session that started the sub agent.
 * @param child The session of the sub agent.
 * @returns The params of the `session/update` notification.
 */
function subagentSpawned(acpSessionId: string, child: string): unknown {
  return {
    sessionId: acpSessionId,
    update: {
      sessionUpdate: 'subagent_spawned',
      subagentSessionId: child,
      name: 'Find the words',
      task: 'Read words.txt',
      capabilities: {},
    },
  };
}

/**
 * A text chunk of one session.
 *
 * @param acpSessionId The session.
 * @param text The text.
 * @returns The params of the `session/update` notification.
 */
function chunk(acpSessionId: string, text: string): unknown {
  return {
    sessionId: acpSessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  };
}

test('the updates of a sub agent reach the browsers of its thread, as sent', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  const elsewhere = fakeHandle(2, 'acp-kept');
  up.attach(watcher);
  up.attach(elsewhere);

  adapter.notify('session/update', subagentSpawned('acp-gone', 'child-1'));
  // A sub agent of the sub agent belongs to the same thread.
  adapter.notify('session/update', subagentSpawned('child-1', 'child-2'));
  adapter.notify('session/update', chunk('child-1', 'from the sub agent'));
  adapter.notify('session/update', chunk('child-2', 'from the nested sub agent'));

  await expect
    .poll(() => watcher.told.filter((p) => (p as { update?: unknown }).update).length)
    .toBe(4);
  // The session ids stay the sub agents' own, which is how the dashboard tells them apart.
  assert.deepEqual(
    watcher.told.flatMap((p) => ((p as { update?: unknown }).update ? [threadOf(p)] : [])),
    ['acp-gone', 'child-1', 'child-1', 'child-2'],
  );
  assert.equal(elsewhere.told.filter((p) => (p as { update?: unknown }).update).length, 0);
});

test('a permission request of a sub agent goes to the browser of its thread', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);

  adapter.notify('session/update', subagentSpawned('acp-gone', 'child-1'));
  adapter.push(permissionFrame('child-1'));

  await expect.poll(() => watcher.asked.length).toBe(1);
  assert.equal(threadOf(watcher.asked[0]), 'child-1');
  assert.equal(manager.pending.countForBox('s1'), 0);
});

test('a child session of opencode arrives as a sub agent session', async () => {
  const adapter = new FakeAdapter((msg) => {
    if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
    return {};
  });
  fakeDocker(adapter);

  const up = manager.upstream('s1');
  await up.ensureStarted();
  const watcher = fakeHandle(1, 'acp-gone');
  up.attach(watcher);

  const child = {
    rootSessionId: 'acp-gone',
    childSessionId: 'ses-child',
    parentSessionId: 'acp-gone',
    depth: 1,
    title: 'Read the word list',
  };
  adapter.notify('opencode/session/child_update', { ...child, type: 'status', status: 'created' });
  adapter.notify('opencode/session/child_update', { ...child, type: 'status', status: 'running' });
  adapter.notify('opencode/session/child_update', {
    ...child,
    type: 'update',
    update: { sessionUpdate: 'tool_call', toolCallId: 'ses-child:call-1', title: 'read' },
  });
  adapter.notify('opencode/session/child_update', {
    ...child,
    type: 'status',
    status: 'interrupted',
  });

  await expect
    .poll(() => watcher.told.filter((p) => (p as { update?: unknown }).update).length)
    .toBe(3);
  assert.deepEqual(
    watcher.told.filter((p) => (p as { update?: unknown }).update),
    [
      {
        sessionId: 'acp-gone',
        update: {
          sessionUpdate: 'subagent_spawned',
          subagentSessionId: 'ses-child',
          name: 'Read the word list',
          capabilities: {},
        },
      },
      {
        sessionId: 'ses-child',
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses-child:call-1', title: 'read' },
      },
      {
        sessionId: 'acp-gone',
        update: {
          sessionUpdate: 'subagent_state_update',
          subagentSessionId: 'ses-child',
          state: 'cancelled',
        },
      },
    ],
  );
});

/**
 * Lists all work sessions.
 *
 * @returns The sessions, oldest first.
 */
function workSessions() {
  return listSessions(db, null, 0, Number.MAX_SAFE_INTEGER);
}

test('a prompt goes to the work log with its first line and the tokens of the turn', async () => {
  fakeDocker(
    new FakeAdapter((msg) => {
      if (msg.method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
      if (msg.method === 'session/prompt') {
        return {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 5,
            outputTokens: 7,
            cachedReadTokens: 100,
            cachedWriteTokens: 20,
            totalTokens: 132,
          },
        };
      }
      return {};
    }),
  );
  const up = manager.upstream('s1');
  await up.ensureStarted();

  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'Make the proxy stop\nlogging bodies' }],
  });
  await up.forwardRequest('session/prompt', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'and the headers' }],
  });

  const [session, ...rest] = workSessions();
  assert.equal(rest.length, 0);
  assert.equal(session?.threadId, 't1');
  assert.equal(session?.threadTitle, 'Make the proxy stop');
  assert.deepEqual(session?.prompts, ['Make the proxy stop', 'and the headers']);
  assert.equal(session?.inputTokens, 10);
  assert.equal(session?.outputTokens, 14);
  assert.equal(session?.cachedReadTokens, 200);
  assert.equal(session?.cachedWriteTokens, 40);
});

test('a steer adds its line to the work log only when the adapter injects it', async () => {
  fakeDocker(steeringAdapter('promptRequired'));
  const up = manager.upstream('s1');
  await up.ensureStarted();

  await up.forwardRequest('_session/steering', {
    sessionId: 'acp-gone',
    prompt: [{ type: 'text', text: 'also check the tests' }],
  });
  assert.deepEqual(workSessions()[0]?.prompts, []);
});

test('a permission answer and a cancel go to the work log', async () => {
  const adapter = plainAdapter();
  fakeDocker(adapter);
  const up = manager.upstream('s1');
  await up.ensureStarted();
  up.attach(fakeHandle(1, 'acp-gone'));

  adapter.push(permissionFrame('acp-gone'));
  await expect.poll(() => workSessions().length).toBe(1);
  assert.equal(workSessions()[0]?.threadId, 't1');

  await up.forwardNotification('session/cancel', { sessionId: 'acp-kept' });
  assert.deepEqual(
    workSessions().map((s) => s.threadId),
    ['t1', 't2'],
  );
});

test('opening a thread does not go to the work log', async () => {
  fakeDocker(plainAdapter());
  const up = manager.upstream('s1');
  const reader = fakeHandle(1, null);
  up.attach(reader);
  await up.pin(reader, 't2');

  assert.equal(workSessions().length, 0);
});

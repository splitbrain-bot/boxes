import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'vitest';
import {
  type BoxRow,
  type Db,
  getThread,
  insertThread,
  openDb,
  setThreadTitle,
  type ThreadRow,
} from './db.ts';
import {
  addUsage,
  BOX_ACTION_INTERVAL_MS,
  listSessions,
  MAX_SESSION_PROMPTS,
  purgeSessions,
  recordAction,
  SESSION_GAP_MS,
  SESSION_MIN_MS,
} from './worklog.ts';

/** The temporary data directory of each test. */
let dir: string;
/** The database of each test. */
let db: Db;

/** A fixed start time for the actions of a test. */
const T0 = 1_700_000_000_000;

/** One minute in milliseconds. */
const MIN = 60_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'boxes-worklog-'));
  db = openDb(dir);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Inserts a box and returns its row.
 *
 * @param id The box id.
 * @param owner The owner of the box.
 * @returns The row.
 */
function insertBox(id: string, owner = ''): BoxRow {
  db.prepare(
    `INSERT INTO boxes (id, name, owner, profile, status, created_at, last_active_at)
     VALUES (?, ?, ?, 'DEFAULT', 'running', 0, 0)`,
  ).run(id, `box ${id}`, owner);
  return db.prepare('SELECT * FROM boxes WHERE id = ?').get(id) as BoxRow;
}

/**
 * Inserts a thread of a box and returns its row.
 *
 * @param boxId The box id.
 * @param lastActiveAt The time of the last activity of the thread.
 * @returns The row.
 */
function thread(boxId: string, lastActiveAt = T0): ThreadRow {
  const row = insertThread(db, boxId, { harness: 'claude' });
  db.prepare('UPDATE threads SET last_active_at = ? WHERE id = ?').run(lastActiveAt, row.id);
  return getThread(db, row.id) as ThreadRow;
}

/**
 * Lists all sessions.
 *
 * @param owner The owner, or null for every owner.
 * @returns The sessions.
 */
function all(owner: string | null = null) {
  return listSessions(db, owner, 0, Number.MAX_SAFE_INTEGER);
}

test('actions within the gap extend one session', () => {
  const box = insertBox('b1');
  const t = thread('b1');
  const first = recordAction(db, box, t, 'fix the login', T0);
  const second = recordAction(db, box, t, null, T0 + 10 * MIN);
  const third = recordAction(db, box, t, 'add tests', T0 + 10 * MIN + SESSION_GAP_MS);

  assert.equal(second, first);
  assert.equal(third, first);
  const [session] = all();
  assert.equal(session?.startedAt, T0);
  assert.equal(session?.lastActionAt, T0 + 10 * MIN + SESSION_GAP_MS);
  assert.deepEqual(session?.prompts, ['fix the login', 'add tests']);
  assert.equal(session?.harness, 'claude');
  assert.equal(session?.boxName, 'box b1');
});

test('a gap longer than the limit starts a new session', () => {
  const box = insertBox('b1');
  const t = thread('b1');
  const first = recordAction(db, box, t, null, T0);
  const second = recordAction(db, box, t, null, T0 + SESSION_GAP_MS + 1);

  assert.notEqual(second, first);
  assert.equal(all().length, 2);
});

test('each thread has its own sessions', () => {
  const box = insertBox('b1');
  const a = thread('b1');
  const b = thread('b1');

  assert.notEqual(recordAction(db, box, a, null, T0), recordAction(db, box, b, null, T0 + MIN));
});

test('a session counts at least the minimum duration', () => {
  const box = insertBox('b1');
  const t = thread('b1');
  recordAction(db, box, t, null, T0);
  recordAction(db, box, t, null, T0 + 2 * SESSION_GAP_MS);
  recordAction(db, box, t, null, T0 + 2 * SESSION_GAP_MS + 12 * MIN);

  assert.deepEqual(
    all().map((s) => s.durationMs),
    [SESSION_MIN_MS, 12 * MIN],
  );
});

test('the title follows the thread and falls back to the thread number', () => {
  const box = insertBox('b1');
  const t = thread('b1');
  recordAction(db, box, t, null, T0);
  assert.equal(all()[0]?.threadTitle, 'Thread 1');

  setThreadTitle(db, t.id, 'Login fix');
  recordAction(db, box, getThread(db, t.id) as ThreadRow, null, T0 + MIN);
  assert.equal(all()[0]?.threadTitle, 'Login fix');
});

test('a session keeps at most the maximum number of prompt lines', () => {
  const box = insertBox('b1');
  const t = thread('b1');
  for (let i = 0; i < MAX_SESSION_PROMPTS + 5; i++) recordAction(db, box, t, `prompt ${i}`, T0 + i);

  const prompts = all()[0]?.prompts ?? [];
  assert.equal(prompts.length, MAX_SESSION_PROMPTS);
  assert.equal(prompts[0], 'prompt 0');
});

test('a box action goes to the thread of the newest session', () => {
  const box = insertBox('b1');
  const b = thread('b1', T0);
  thread('b1', T0 + 5 * MIN);
  recordAction(db, box, b, null, T0 + MIN);
  const session = recordAction(db, box, null, null, T0 + 2 * MIN);

  assert.equal(all().find((s) => s.id === session)?.threadId, b.id);
});

test('a box action without a session goes to the most recently active thread', () => {
  const box = insertBox('b1');
  thread('b1', T0);
  const newer = thread('b1', T0 + MIN);
  recordAction(db, box, null, null, T0 + 2 * MIN);

  assert.equal(all()[0]?.threadId, newer.id);
});

test('a box action in a box without a thread gets a session without a thread', () => {
  const box = insertBox('b1');
  recordAction(db, box, null, null, T0);

  const [session] = all();
  assert.equal(session?.threadId, null);
  assert.equal(session?.threadTitle, null);
  assert.equal(session?.harness, null);
});

test('box actions write at most once in the interval', () => {
  const box = insertBox('b1');
  const t = thread('b1');
  recordAction(db, box, t, null, T0);
  recordAction(db, box, null, null, T0 + BOX_ACTION_INTERVAL_MS - 1);
  assert.equal(all()[0]?.lastActionAt, T0);

  recordAction(db, box, null, null, T0 + BOX_ACTION_INTERVAL_MS);
  assert.equal(all()[0]?.lastActionAt, T0 + BOX_ACTION_INTERVAL_MS);
});

test('the usage of turns adds up, and a malformed usage adds nothing', () => {
  const box = insertBox('b1');
  const session = recordAction(db, box, thread('b1'), null, T0);
  const usage = { inputTokens: 10, outputTokens: 20, cachedReadTokens: 300, cachedWriteTokens: 40 };
  addUsage(db, session, usage);
  addUsage(db, session, usage);
  addUsage(db, session, undefined);
  addUsage(db, session, { inputTokens: 'many', outputTokens: -5 });

  const [row] = all();
  assert.equal(row?.inputTokens, 20);
  assert.equal(row?.outputTokens, 40);
  assert.equal(row?.cachedReadTokens, 600);
  assert.equal(row?.cachedWriteTokens, 80);
});

test('the list filters by owner and by start time', () => {
  const mine = insertBox('b1', 'alice');
  const theirs = insertBox('b2', 'bob');
  recordAction(db, mine, thread('b1'), null, T0);
  recordAction(db, theirs, thread('b2'), null, T0);
  recordAction(db, mine, null, null, T0 + 2 * SESSION_GAP_MS);

  assert.equal(all('alice').length, 2);
  assert.equal(all().length, 3);
  assert.equal(listSessions(db, 'alice', T0 + 1, T0 + 3 * SESSION_GAP_MS).length, 1);
});

test('the sessions stay after the box and its threads are deleted', () => {
  const box = insertBox('b1');
  recordAction(db, box, thread('b1'), null, T0);
  db.prepare('DELETE FROM threads WHERE box_id = ?').run('b1');
  db.prepare("UPDATE boxes SET status = 'deleted' WHERE id = ?").run('b1');

  assert.equal(all()[0]?.threadTitle, 'Thread 1');
});

test('the purge deletes the sessions whose last action is older than the limit', () => {
  const box = insertBox('b1');
  const t = thread('b1');
  recordAction(db, box, t, null, T0);
  recordAction(db, box, t, null, T0 + 2 * SESSION_GAP_MS);

  assert.equal(purgeSessions(db, T0 + 1), 1);
  assert.equal(all().length, 1);
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, test } from 'vitest';
import {
  type Db,
  MIGRATIONS,
  openDb,
  readAppKey,
  readHarnessCatalog,
  recordModelOptions,
  touchBox,
  upsertHarnessCatalog,
} from './db.ts';

/** The temporary data directory of each test. */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'boxes-db-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Builds a database at the version before threads. Its one box holds its
 * session in `acp_session_id`, or no session when the value is null.
 *
 * @param withAcpSessionId The session id of the box, or null.
 */
function atVersion3(withAcpSessionId: string | null): void {
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, 3)) db.exec(sql);
  db.pragma('user_version = 3');
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, acp_session_id,
       turn_active, created_at, last_active_at)
     VALUES ('s1', 'old box', 'DEFAULT', 'img', '["claude-agent-acp"]', 'c1',
       'bn-s1', '10.200.0.0/24', 'ws-s1', 'home-s1', 'running', ?, 0, 1000, 2000)`,
  ).run(withAcpSessionId);
  db.close();
}

/**
 * Reads the column names of a table.
 *
 * @param db The database.
 * @param table The name of the table.
 * @returns The column names, in table order.
 */
function columns(db: Db, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);
}

test('an existing conversation becomes the box first thread', () => {
  atVersion3('acp-abc');
  const db = openDb(dir);
  try {
    const threads = db.prepare('SELECT * FROM threads').all() as Array<Record<string, unknown>>;
    assert.equal(threads.length, 1);
    assert.equal(threads[0]!.box_id, 's1');
    assert.equal(threads[0]!.acp_session_id, 'acp-abc');
    assert.equal(threads[0]!.ordinal, 1);
    // The timestamps of the box carry over, because the thread is the old
    // session of the box and not a new one.
    assert.equal(threads[0]!.created_at, 1000);
    assert.equal(threads[0]!.last_active_at, 2000);

    // The column it replaces is gone, so nothing can keep writing to it.
    assert.ok(!columns(db, 'boxes').includes('acp_session_id'));
    // The migrations also drop current_thread_id.
    assert.ok(!columns(db, 'boxes').includes('current_thread_id'));
  } finally {
    db.close();
  }
});

test('a box that never had a conversation gets no thread', () => {
  atVersion3(null);
  const db = openDb(dir);
  try {
    // The orchestrator creates one on the next spawn.
    const count = db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number };
    assert.equal(count.n, 0);
  } finally {
    db.close();
  }
});

/**
 * Builds a database at the version before the turn flag moved to the threads.
 *
 * @param turnActive The turn flag of the box, 1 or 0.
 */
function atVersion4(turnActive: number): void {
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, 4)) db.exec(sql);
  db.pragma('user_version = 4');
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, current_thread_id,
       turn_active, created_at, last_active_at)
     VALUES ('s1', 'busy box', 'DEFAULT', 'img', '["claude-agent-acp"]', 'c1',
       'bn-s1', '10.200.0.0/24', 'ws-s1', 'home-s1', 'running', 't1', ?, 1000, 2000)`,
  ).run(turnActive);
  db.prepare(
    `INSERT INTO threads (id, session_id, acp_session_id, title, ordinal,
       created_at, last_active_at)
     VALUES ('t1', 's1', 'acp-abc', NULL, 1, 1000, 2000)`,
  ).run();
  db.close();
}

test('a running turn moves onto the threads, starting cleared', () => {
  // The orchestrator stopped during a turn, and the upgrade finds that state.
  atVersion4(1);
  const db = openDb(dir);
  try {
    // A turn cannot survive the restart that applies the migration, so every
    // thread starts at 0.
    const thread = db.prepare('SELECT * FROM threads WHERE id = ?').get('t1') as Record<
      string,
      unknown
    >;
    assert.equal(thread.turn_active, 0);
    // The column it replaces is gone, so nothing can keep writing to it.
    assert.ok(!columns(db, 'boxes').includes('turn_active'));
    // The session and the identity of the thread stay the same.
    assert.equal(thread.acp_session_id, 'acp-abc');
    assert.equal(thread.ordinal, 1);
  } finally {
    db.close();
  }
});

test('a queued permission request gains the thread that asked', () => {
  atVersion4(0);
  const db = openDb(dir);
  try {
    // The column is nullable and has no backfill on purpose. At boot, clearStale
    // removes each row of a previous process, so no old row stays after the change.
    assert.ok(columns(db, 'pending_requests').includes('acp_session_id'));
  } finally {
    db.close();
  }
});

/**
 * Builds a database at the version before push subscriptions, workspace
 * directories and the review columns. It is the last state of a deployment
 * without all three.
 */
function atVersion5(): void {
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, 5)) db.exec(sql);
  db.pragma('user_version = 5');
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, current_thread_id,
       created_at, last_active_at)
     VALUES ('s1', 'volume box', 'DEFAULT', 'img', '["claude-agent-acp"]', 'c1',
       'bn-s1', '10.200.0.0/24', 'ws-s1', 'home-s1', 'stopped', NULL, 1000, 2000)`,
  ).run();
  db.close();
}

test('a box from before workspace directories loses its volume columns', () => {
  atVersion5();
  const db = openDb(dir);
  try {
    // The row stays. Its directories are named by its id, so no column
    // records where they are.
    const box = db.prepare('SELECT name FROM boxes WHERE id = ?').get('s1') as {
      name: string;
    };
    assert.equal(box.name, 'volume box');
    for (const column of ['ws_volume', 'home_volume', 'workspace_dir', 'home_dir']) {
      assert.ok(!columns(db, 'boxes').includes(column), column);
    }
  } finally {
    db.close();
  }
});

/**
 * Upgrades a deployment on the push notification release. Two migrations
 * were written for the same index. The migration that shipped first must keep
 * the index, or a database that applied it runs the wrong statement in its place.
 */
test('a deployment on the previous release upgrades cleanly', () => {
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, 6)) db.exec(sql);
  db.pragma('user_version = 6');
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, current_thread_id,
       created_at, last_active_at)
     VALUES ('live', 'on the old release', 'DEFAULT', 'img', '[]', 'c1',
       'bn-live', '10.200.0.0/24', 'ws-live', 'home-live', 'stopped', NULL, 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label,
       created_at, last_used_at)
     VALUES ('https://push.example/x', 'key', 'auth', 'phone', 1000, 2000)`,
  ).run();
  db.close();

  const upgraded = openDb(dir);
  try {
    const boxes = columns(upgraded, 'boxes');
    // The base revision of the review stays as an expression.
    assert.ok(boxes.includes('review_base_rev'));
    // Its root and resolved commit are dropped. The review covers the whole
    // workspace, and one expression resolves separately in each repository.
    assert.ok(!boxes.includes('review_root'));
    assert.ok(!boxes.includes('review_base_commit'));

    // The migration that shipped first kept its index, so its table still
    // exists and still holds its rows.
    assert.ok(columns(upgraded, 'push_subscriptions').includes('endpoint'));
    const push = upgraded.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as {
      n: number;
    };
    assert.equal(push.n, 1);
  } finally {
    upgraded.close();
  }
});

test('threads from before the mode column upgrade to the deployment default', () => {
  const db = new Database(join(dir, 'boxes.db'));
  // The schema before the migration that adds the two columns.
  const before = MIGRATIONS.findIndex((sql) => sql.includes('ADD COLUMN mode_id'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, current_thread_id,
       created_at, last_active_at)
     VALUES ('live', 'from before modes were kept', 'DEFAULT', 'img', '[]', 'c1',
       'bn-live', '10.200.0.0/24', '', 'home-live', 'running', 't1', 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO threads (id, session_id, acp_session_id, title, ordinal,
       created_at, last_active_at)
     VALUES ('t1', 'live', 'acp-1', NULL, 1, 1000, 2000)`,
  ).run();
  db.close();

  const upgraded = openDb(dir);
  try {
    assert.ok(columns(upgraded, 'threads').includes('mode_id'));

    // No backfill: a null mode means the mode its harness starts a thread in.
    // A later migration moves the model into the config map, and a thread
    // without a model gets an empty map.
    const row = upgraded.prepare("SELECT mode_id, config FROM threads WHERE id = 't1'").get() as {
      mode_id: string | null;
      config: string;
    };
    assert.deepEqual(row, { mode_id: null, config: '{}' });
  } finally {
    upgraded.close();
  }
});

test('the agent tables arrive with a global set, and existing boxes select none', () => {
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, 8)) db.exec(sql);
  db.pragma('user_version = 8');
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, current_thread_id,
       created_at, last_active_at)
     VALUES ('live', 'from before agent sets', 'DEFAULT', 'img', '[]', 'c1',
       'bn-live', '10.200.0.0/24', '', 'home-live', 'stopped', NULL, 1000, 2000)`,
  ).run();
  db.close();

  const upgraded = openDb(dir);
  try {
    // The migration inserts the set, and no code creates it on demand. So a
    // deployment has exactly one global set from the start.
    const sets = upgraded.prepare('SELECT id, name FROM agent_sets').all();
    assert.deepEqual(sets, [{ id: 'global', name: 'Global' }]);

    // A box that predates the feature gets the global set and nothing else.
    const rows = upgraded.prepare("SELECT set_id FROM box_agent_sets WHERE box_id = 'live'").all();
    assert.deepEqual(rows, []);
  } finally {
    upgraded.close();
  }
});

test('a database that has an exec log loses it', () => {
  // Nothing reads the exec log, so the upgrade drops the table.
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, 16)) db.exec(sql);
  db.pragma('user_version = 16');
  db.prepare(
    `INSERT INTO exec_log (session_id, thread_id, command, output, exit_code, truncated,
       timed_out, started_at, finished_at)
     VALUES ('s1', 't1', 'git status', 'clean', 0, 0, 0, 1000, 2000)`,
  ).run();
  db.close();

  const upgraded = openDb(dir);
  try {
    const table = upgraded
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'exec_log'")
      .get();
    assert.equal(table, undefined);
  } finally {
    upgraded.close();
  }
});

test('threads from before the done column read as not done', () => {
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, 15)) db.exec(sql);
  db.pragma('user_version = 15');
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, current_thread_id,
       created_at, last_active_at)
     VALUES ('live', 'from before threads were marked', 'DEFAULT', 'img', '[]', 'c1',
       'bn-live', '10.200.0.0/24', '', 'home-live', 'running', 't1', 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO threads (id, session_id, acp_session_id, title, ordinal,
       created_at, last_active_at)
     VALUES ('t1', 'live', 'acp-1', NULL, 1, 1000, 2000)`,
  ).run();
  db.close();

  const upgraded = openDb(dir);
  try {
    assert.ok(columns(upgraded, 'threads').includes('done'));

    // The user sets the mark, so a thread from before the column is not done.
    const row = upgraded.prepare("SELECT done FROM threads WHERE id = 't1'").get() as {
      done: number;
    };
    assert.equal(row.done, 0);
  } finally {
    upgraded.close();
  }
});

test('boxes from before the token column each get one of their own', () => {
  const before = MIGRATIONS.findIndex((sql) => sql.includes('ADD COLUMN ws_token'));
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  for (const id of ['s1', 's2']) {
    db.prepare(
      `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
         network_name, subnet, ws_volume, home_volume, status, created_at, last_active_at)
       VALUES (?, 'old box', 'DEFAULT', 'img', '["claude-agent-acp"]', 'c1',
         ?, '10.200.0.0/24', '', '', 'running', 1000, 2000)`,
    ).run(id, `bn-${id}`);
  }
  db.close();

  const upgraded = openDb(dir);
  try {
    // An existing box stays reachable, so it needs a token now rather than at
    // its next start.
    const rows = upgraded.prepare('SELECT id, ws_token FROM boxes ORDER BY id').all() as Array<{
      id: string;
      ws_token: string;
    }>;
    assert.equal(rows.length, 2);
    for (const row of rows) assert.match(row.ws_token, /^[0-9a-f]{64}$/);
    // One each, so a leaked token cannot open another box.
    assert.notEqual(rows[0]!.ws_token, rows[1]!.ws_token);
  } finally {
    upgraded.close();
  }
});

test('stored slash commands are dropped, and the skills stay', () => {
  const before = MIGRATIONS.findIndex((sql) => sql.includes('agent_items_new'));
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  const insert = db.prepare(
    `INSERT INTO agent_items (set_id, kind, name, content, created_at, updated_at)
     VALUES ('global', ?, ?, ?, 1000, 2000)`,
  );
  insert.run('skill', 'review', 'a skill');
  insert.run('command', 'ship', 'a command');
  // A command could share its name with a skill, which the new key forbids.
  insert.run('command', 'review', 'a command');
  db.close();

  const upgraded = openDb(dir);
  try {
    assert.deepEqual(upgraded.prepare('SELECT * FROM agent_items').all(), [
      {
        set_id: 'global',
        name: 'review',
        content: 'a skill',
        created_at: 1000,
        updated_at: 2000,
      },
    ]);
  } finally {
    upgraded.close();
  }
});

test('a database written by a newer build is refused rather than opened', () => {
  // After a rollback, the queries of this build name columns that a later
  // migration changed. A refusal at boot is better than a failure at the first request.
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS) db.exec(sql);
  db.pragma(`user_version = ${MIGRATIONS.length + 1}`);
  db.close();

  assert.throws(() => openDb(dir), {
    message: new RegExp(`version ${MIGRATIONS.length + 1}.*knows ${MIGRATIONS.length}`, 's'),
  });
});

/**
 * Inserts a live box row for the current schema.
 *
 * @param db The database.
 * @param id The id of the box.
 */
function insertLiveBox(db: Db, id: string): void {
  db.prepare(
    `INSERT INTO boxes (id, name, profile, status, created_at, last_active_at)
     VALUES (?, 'test', 'DEFAULT', 'running', 1000, 2000)`,
  ).run(id);
}

test('a deleted box takes no more writes', () => {
  // A delete sets the tombstone before it clears the tables. Work that still
  // runs, for example an upstream that settles, must not change the row.
  const db = openDb(dir);
  insertLiveBox(db, 's1');

  db.prepare("UPDATE boxes SET status = 'deleted' WHERE id = 's1'").run();
  touchBox(db, 's1');

  const row = db.prepare('SELECT last_active_at FROM boxes WHERE id = ?').get('s1') as {
    last_active_at: number;
  };
  assert.equal(row.last_active_at, 2000);
  db.close();
});

/**
 * Builds a database at the version before credentials, harnesses and the
 * config map, with one live box, one thread left on a model and one without.
 */
function atLastRelease(): void {
  const db = new Database(join(dir, 'boxes.db'));
  const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE credentials'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  db.prepare(
    `INSERT INTO sessions (id, name, profile, image, agent_cmd, container_id,
       network_name, subnet, ws_volume, home_volume, status, current_thread_id,
       created_at, last_active_at)
     VALUES ('live', 'from before credentials moved', 'DEFAULT', 'img',
       '["claude-agent-acp"]', 'c1',
       'bn-live', '10.200.0.0/24', '', 'home-live', 'running', 't1', 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO threads (id, session_id, acp_session_id, title, ordinal,
       mode_id, model_id, created_at, last_active_at)
     VALUES ('t1', 'live', 'acp-1', NULL, 1, 'plan', 'opus', 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO threads (id, session_id, acp_session_id, title, ordinal,
       mode_id, model_id, created_at, last_active_at)
     VALUES ('t2', 'live', 'acp-2', NULL, 2, NULL, NULL, 1000, 2000)`,
  ).run();
  db.close();
}

test('the credential and settings tables arrive empty on an existing deployment', () => {
  atLastRelease();

  const upgraded = openDb(dir);
  try {
    // Nothing is carried over from the environment. A deployment that had
    // credentials in its .env enters them again on the settings page.
    const credentials = upgraded.prepare('SELECT COUNT(*) AS n FROM credentials').get() as {
      n: number;
    };
    assert.equal(credentials.n, 0);
    const settings = upgraded.prepare('SELECT COUNT(*) AS n FROM settings').get() as {
      n: number;
    };
    assert.equal(settings.n, 0);

    assert.deepEqual(columns(upgraded, 'settings'), ['owner', 'key', 'value', 'updated_at']);
    assert.deepEqual(columns(upgraded, 'credentials'), [
      'owner',
      'id',
      'method',
      'secret',
      'account',
      'expires_at',
      'refreshed_at',
      'status',
      'last_error',
      'placeholder',
      'created_at',
      'updated_at',
    ]);

    // The box stays the same. It gets a placeholder for each stored credential
    // when its container is created again.
    const row = upgraded.prepare("SELECT name FROM boxes WHERE id = 'live'").get() as {
      name: string;
    };
    assert.equal(row.name, 'from before credentials moved');
  } finally {
    upgraded.close();
  }
});

test('a thread from before harnesses is Claude, on the model it was left on', () => {
  atLastRelease();
  const upgraded = openDb(dir);
  try {
    // Each old thread is a Claude thread, and the column default says so
    // without a backfill.
    const threads = upgraded
      .prepare('SELECT id, harness, mode_id, config FROM threads ORDER BY ordinal')
      .all() as Array<{ id: string; harness: string; mode_id: string | null; config: string }>;
    assert.deepEqual(threads, [
      // The model becomes one entry of the config map with the same meaning,
      // because both adapters call that option `model`. The mode stays in its
      // own column, because ACP has modes as a separate concept.
      { id: 't1', harness: 'claude', mode_id: 'plan', config: '{"model":"opus"}' },
      // A thread without a model gets an empty map and uses the default of its
      // harness.
      { id: 't2', harness: 'claude', mode_id: null, config: '{}' },
    ]);
    // The column it replaces is gone, so nothing can keep writing to it.
    assert.ok(!columns(upgraded, 'threads').includes('model_id'));

    // The argv comes from the harness registry, because a box may need
    // either adapter.
    assert.ok(!columns(upgraded, 'boxes').includes('agent_cmd'));

    // The catalogue arrives empty. An adapter fills it when it answers for a
    // thread. Until then, a dialog offers only the choice of agent.
    assert.deepEqual(columns(upgraded, 'harness_catalog'), [
      'harness',
      'modes',
      'config_options',
      'seen_at',
      'model_options',
    ]);
    const cached = upgraded.prepare('SELECT COUNT(*) AS n FROM harness_catalog').get() as {
      n: number;
    };
    assert.equal(cached.n, 0);
  } finally {
    upgraded.close();
  }
});

test('the catalogue keeps the half an answer says nothing about', () => {
  const db = openDb(dir);
  try {
    // A `session/new` answer has both lists. A dialog without an adapter reads
    // them.
    upsertHarnessCatalog(
      db,
      'claude',
      { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] },
      [{ id: 'model', category: 'model', currentValue: 'opus' }],
    );
    assert.deepEqual(readHarnessCatalog(db, 'claude'), {
      modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'plan' }] },
      configOptions: [{ id: 'model', category: 'model', currentValue: 'opus' }],
      modelOptions: {},
      seenAt: readHarnessCatalog(db, 'claude')!.seenAt,
    });

    // An answer with only one list leaves the other in place. The dialog has
    // no other way to get it.
    upsertHarnessCatalog(db, 'claude', null, [
      { id: 'model', category: 'model', currentValue: 'sonnet' },
    ]);
    const after = readHarnessCatalog(db, 'claude');
    assert.equal(after?.modes?.currentModeId, 'auto');
    assert.deepEqual(after?.configOptions, [
      { id: 'model', category: 'model', currentValue: 'sonnet' },
    ]);

    // A harness without an adapter answer has no cache. The dialog of a new
    // deployment works without it.
    assert.equal(readHarnessCatalog(db, 'codex'), null);
  } finally {
    db.close();
  }
});

test('the catalogue keeps the options of each model', () => {
  const db = openDb(dir);
  const effort = (value: string) => ({
    id: 'effort',
    category: 'thought_level',
    currentValue: value,
  });
  try {
    // Without a catalogue, nothing is recorded.
    recordModelOptions(db, 'claude', 'opus', [effort('high')]);
    assert.equal(readHarnessCatalog(db, 'claude'), null);

    upsertHarnessCatalog(db, 'claude', null, [{ id: 'model', category: 'model' }]);
    recordModelOptions(db, 'claude', 'opus', [effort('high')]);
    recordModelOptions(db, 'claude', 'haiku', []);
    recordModelOptions(db, 'claude', 'opus', [effort('low')]);
    assert.deepEqual(readHarnessCatalog(db, 'claude')?.modelOptions, {
      opus: [effort('low')],
      haiku: [],
    });

    // A new answer keeps the options of the models.
    upsertHarnessCatalog(db, 'claude', null, [{ id: 'model', category: 'model' }]);
    assert.deepEqual(Object.keys(readHarnessCatalog(db, 'claude')?.modelOptions ?? {}), [
      'opus',
      'haiku',
    ]);
  } finally {
    db.close();
  }
});

/**
 * Builds a database at the version before the app keys, with one credential
 * from before placeholders were stored with it.
 */
function atLastReleaseBeforeAppKeys(): void {
  const db = new Database(join(dir, 'boxes.db'));
  const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE app_keys'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  db.prepare(
    `INSERT INTO credentials (id, method, secret, account, status, created_at, updated_at)
     VALUES ('github', 'token', 'ghp_therealtoken', 'oken', 'ok', 1000, 2000)`,
  ).run();
  db.close();
}

test('a stored credential gets a placeholder shaped like its token, and the app keys arrive empty', () => {
  atLastReleaseBeforeAppKeys();

  const upgraded = openDb(dir);
  try {
    // The credential stays and gets a placeholder for a box. The placeholder has
    // the prefix of the tokens of the service, so a client accepts its format.
    const row = upgraded
      .prepare("SELECT secret, placeholder FROM credentials WHERE id = 'github'")
      .get() as { secret: string; placeholder: string };
    assert.equal(row.secret, 'ghp_therealtoken');
    assert.match(row.placeholder, /^ghp_[0-9A-F]{36}$/);

    // The table starts empty. The orchestrator makes new keys at first use.
    assert.deepEqual(columns(upgraded, 'app_keys'), ['key', 'value', 'created_at']);
    const keys = upgraded.prepare('SELECT COUNT(*) AS n FROM app_keys').get() as { n: number };
    assert.equal(keys.n, 0);
  } finally {
    upgraded.close();
  }
});

/**
 * Writes a database at the last migration before the owners, with one row in
 * each table that gets an owner.
 */
function atLastReleaseBeforeOwners(): void {
  const db = new Database(join(dir, 'boxes.db'));
  const before = MIGRATIONS.findIndex((sql) => sql.includes('ADD COLUMN owner'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  db.prepare(
    `INSERT INTO boxes (id, name, status, created_at, last_active_at)
     VALUES ('live', 'a box', 'running', 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO credentials (id, method, secret, placeholder, created_at, updated_at)
     VALUES ('github', 'token', 'ghp_therealtoken', 'ghp_placeholder', 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO api_keys (name, hosts, secret, placeholder, created_at, updated_at)
     VALUES ('KEY', '["example.com"]', 'secret', 'placeholder', 1000, 2000)`,
  ).run();
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES
       ('git.name', 'Someone', 1000), ('deployment.id', 'cafe0123', 1000)`,
  ).run();
  db.close();
}

test('each row gets the empty user, and the deployment id stays with the deployment', () => {
  atLastReleaseBeforeOwners();

  const upgraded = openDb(dir);
  try {
    for (const table of ['boxes', 'credentials', 'agent_sets', 'settings']) {
      const owners = upgraded.prepare(`SELECT DISTINCT owner FROM ${table}`).all();
      assert.deepEqual(owners, [{ owner: '' }], table);
    }
    const secret = upgraded.prepare("SELECT secret FROM credentials WHERE id = 'github'").get();
    assert.deepEqual(secret, { secret: 'ghp_therealtoken' });

    // The global set keeps its id and gets the flag.
    const sets = upgraded.prepare('SELECT id, global FROM agent_sets').all();
    assert.deepEqual(sets, [{ id: 'global', global: 1 }]);
    const apiKeys = upgraded.prepare('SELECT set_id, name FROM agent_api_keys').all();
    assert.deepEqual(apiKeys, [{ set_id: 'global', name: 'KEY' }]);

    // The deployment id is no setting of a user.
    assert.equal(readAppKey<string>(upgraded, 'deployment.id'), 'cafe0123');
    const keys = upgraded.prepare('SELECT key FROM settings').all();
    assert.deepEqual(keys, [{ key: 'git.name' }]);
  } finally {
    upgraded.close();
  }
});

test('boxes from before the egress profiles each get a proxy token and keep their data', () => {
  const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE egress_profiles'));
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  for (const id of ['b1', 'b2']) {
    db.prepare(
      `INSERT INTO boxes (id, name, owner, status, ws_token, created_at, last_active_at)
       VALUES (?, ?, 'alice', 'stopped', ?, 1000, 2000)`,
    ).run(id, `box ${id}`, `ws-${id}`);
  }
  db.close();

  const upgraded = openDb(dir);
  try {
    const rows = upgraded
      .prepare(
        'SELECT id, name, owner, ws_token, egress_profile_id, proxy_token FROM boxes ORDER BY id',
      )
      .all() as Array<{
      id: string;
      name: string;
      owner: string;
      ws_token: string;
      egress_profile_id: string | null;
      proxy_token: string;
    }>;
    assert.deepEqual(
      rows.map(({ proxy_token: _, ...rest }) => rest),
      [
        { id: 'b1', name: 'box b1', owner: 'alice', ws_token: 'ws-b1', egress_profile_id: null },
        { id: 'b2', name: 'box b2', owner: 'alice', ws_token: 'ws-b2', egress_profile_id: null },
      ],
    );
    for (const row of rows) assert.match(row.proxy_token, /^[0-9a-f]{64}$/);
    assert.notEqual(rows[0]!.proxy_token, rows[1]!.proxy_token);
    assert.deepEqual(upgraded.prepare('SELECT * FROM egress_profiles').all(), []);
  } finally {
    upgraded.close();
  }
});

test('the MCP servers from before the secret rows are deleted, also from the boxes', () => {
  const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE agent_mcp_secrets'));
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  const old = JSON.stringify([{ name: 'Authorization', value: `Bearer \${GITHUB_MCP_TOKEN}` }]);
  db.prepare(
    `INSERT INTO agent_mcp_servers (set_id, name, url, headers, created_at, updated_at)
     VALUES ('global', 'github', 'https://api.githubcopilot.com/mcp/', ?, 1, 1)`,
  ).run(old);
  db.prepare(
    `INSERT INTO boxes (id, name, owner, status, ws_token, created_at, last_active_at, mcp_servers)
     VALUES ('b1', 'box', '', 'stopped', 'ws', 1, 1, ?)`,
  ).run(JSON.stringify([{ name: 'github', url: 'https://api.githubcopilot.com/mcp/' }]));
  db.close();

  const upgraded = openDb(dir);
  try {
    assert.deepEqual(upgraded.prepare('SELECT * FROM agent_mcp_servers').all(), []);
    assert.deepEqual(upgraded.prepare('SELECT mcp_servers FROM boxes').all(), [
      { mcp_servers: '[]' },
    ]);
    assert.deepEqual(upgraded.prepare('SELECT * FROM agent_mcp_secrets').all(), []);
  } finally {
    upgraded.close();
  }
});

test('the agent set of each box moves into the ordered list of the box', () => {
  const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE box_agent_sets'));
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  db.prepare(
    `INSERT INTO agent_sets (id, name, agents_md, created_at, updated_at)
     VALUES ('go', 'Go', '', 1, 1)`,
  ).run();
  for (const [id, setId] of [
    ['b1', 'go'],
    ['b2', null],
  ]) {
    db.prepare(
      `INSERT INTO boxes (id, name, owner, status, ws_token, agent_set_id, created_at, last_active_at)
       VALUES (?, 'box', '', 'stopped', 'ws', ?, 1, 1)`,
    ).run(id, setId);
  }
  db.close();

  const upgraded = openDb(dir);
  try {
    assert.deepEqual(
      upgraded.prepare('SELECT box_id, set_id, position FROM box_agent_sets').all(),
      [{ box_id: 'b1', set_id: 'go', position: 0 }],
    );
    assert.ok(!columns(upgraded, 'boxes').includes('agent_set_id'));
  } finally {
    upgraded.close();
  }
});

test('the API keys of each user move into the global set of the user, with their placeholders', () => {
  const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE agent_api_keys'));
  const db = new Database(join(dir, 'boxes.db'));
  for (const sql of MIGRATIONS.slice(0, before)) db.exec(sql);
  db.pragma(`user_version = ${before}`);
  db.prepare(
    `INSERT INTO agent_sets (id, owner, global, name, agents_md, created_at, updated_at)
     VALUES ('as-alice', 'alice', 1, 'Global', '', 1, 1), ('as-work', 'alice', 0, 'Work', '', 1, 1)`,
  ).run();
  for (const owner of ['alice', 'bob']) {
    db.prepare(
      `INSERT INTO api_keys (owner, name, hosts, secret, placeholder, created_at, updated_at)
       VALUES (?, 'KEY', '["example.com"]', 'secret', ?, 1000, 2000)`,
    ).run(owner, `placeholder-${owner}`);
  }
  db.close();

  const upgraded = openDb(dir);
  try {
    const bobSet = upgraded
      .prepare("SELECT id, name, created_at FROM agent_sets WHERE owner = 'bob' AND global = 1")
      .get() as { id: string; name: string; created_at: number };
    assert.match(bobSet.id, /^as[0-9a-f]{10}$/);
    assert.equal(bobSet.name, 'Global');
    assert.equal(bobSet.created_at, 1000);
    assert.deepEqual(
      upgraded
        .prepare(
          'SELECT set_id, name, hosts, secret, placeholder FROM agent_api_keys ORDER BY set_id',
        )
        .all(),
      [
        {
          set_id: 'as-alice',
          name: 'KEY',
          hosts: '["example.com"]',
          secret: 'secret',
          placeholder: 'placeholder-alice',
        },
        {
          set_id: bobSet.id,
          name: 'KEY',
          hosts: '["example.com"]',
          secret: 'secret',
          placeholder: 'placeholder-bob',
        },
      ].sort((a, b) => a.set_id.localeCompare(b.set_id)),
    );
    assert.equal(
      upgraded.prepare("SELECT name FROM sqlite_master WHERE name = 'api_keys'").get(),
      undefined,
    );
  } finally {
    upgraded.close();
  }
});

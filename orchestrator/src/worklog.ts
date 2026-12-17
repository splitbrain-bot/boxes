/**
 * The work log: the periods in which a user works in the threads of the boxes.
 */

import type { HarnessId, WorkSession } from '../../shared/types.ts';
import { type BoxRow, type Db, getThread, latestThread, type ThreadRow } from './db.ts';

/** The longest gap between two actions of one session. */
export const SESSION_GAP_MS = 15 * 60_000;

/** The shortest time that a session counts as work. */
export const SESSION_MIN_MS = 5 * 60_000;

/** The shortest time between two writes for terminal input or review requests to one session. */
export const BOX_ACTION_INTERVAL_MS = 60_000;

/** The most prompt lines that one session keeps. */
export const MAX_SESSION_PROMPTS = 20;

/** A row of the work_sessions table. */
interface WorkSessionRow {
  /** The id of the session. */
  id: number;
  /** The username of the owner of the box, or the empty user. */
  owner: string;
  /** The id of the box. It can name a deleted box. */
  box_id: string;
  /** The name of the box at the last action. */
  box_name: string;
  /** The id of the thread, or null for a box without a thread. It can name a deleted thread. */
  thread_id: string | null;
  /** The name of the thread at the last action, or null for a box without a thread. */
  thread_title: string | null;
  /** The harness of the thread, or null for a box without a thread. */
  harness: HarnessId | null;
  /** Epoch milliseconds of the first action. */
  started_at: number;
  /** Epoch milliseconds of the last action. */
  last_action_at: number;
  /** A JSON array of the first lines of the prompts, oldest first. */
  prompts: string;
  /** The input tokens without the cached tokens. */
  input_tokens: number;
  /** The output tokens. */
  output_tokens: number;
  /** The input tokens read from the cache. */
  cached_read_tokens: number;
  /** The input tokens written to the cache. */
  cached_write_tokens: number;
}

/**
 * Records one action of the user, and extends or starts the session of its thread.
 *
 * An action without a thread, for example terminal input, goes to the thread of the box with the newest session, or
 * else to the most recently active thread. Such actions write at most once in BOX_ACTION_INTERVAL_MS.
 *
 * @param db The database.
 * @param box The box of the action.
 * @param thread The thread of the action, or null for an action in the box.
 * @param prompt The first line of a prompt that the action sent.
 * @param now The time of the action, in epoch milliseconds.
 * @returns The id of the session.
 */
export function recordAction(
  db: Db,
  box: BoxRow,
  thread: ThreadRow | null,
  prompt: string | null = null,
  now: number = Date.now(),
): number {
  const target = thread ?? threadForBoxAction(db, box.id);
  const title = target ? target.title?.trim() || `Thread ${target.ordinal}` : null;
  const open = db
    .prepare(
      `SELECT * FROM work_sessions WHERE box_id = ? AND thread_id IS ?
        ORDER BY last_action_at DESC LIMIT 1`,
    )
    .get(box.id, target?.id ?? null) as WorkSessionRow | undefined;

  if (!open || now - open.last_action_at > SESSION_GAP_MS) {
    const result = db
      .prepare(
        `INSERT INTO work_sessions (owner, box_id, box_name, thread_id, thread_title, harness, started_at,
                                    last_action_at, prompts)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        box.owner,
        box.id,
        box.name,
        target?.id ?? null,
        title,
        target?.harness ?? null,
        now,
        now,
        JSON.stringify(prompt ? [prompt] : []),
      );
    return Number(result.lastInsertRowid);
  }

  if (!thread && now - open.last_action_at < BOX_ACTION_INTERVAL_MS) return open.id;

  const prompts = JSON.parse(open.prompts) as string[];
  if (prompt && prompts.length < MAX_SESSION_PROMPTS) prompts.push(prompt);
  db.prepare(
    `UPDATE work_sessions SET box_name = ?, thread_title = ?, last_action_at = ?, prompts = ?
      WHERE id = ?`,
  ).run(box.name, title, now, JSON.stringify(prompts), open.id);
  return open.id;
}

/**
 * Gives the thread that an action in a box without a thread belongs to.
 *
 * @param db The database.
 * @param boxId The id of the box.
 * @returns The thread of the newest session of the box, else the most recently active thread, else null.
 */
function threadForBoxAction(db: Db, boxId: string): ThreadRow | null {
  const newest = db
    .prepare(
      `SELECT thread_id FROM work_sessions WHERE box_id = ? AND thread_id IS NOT NULL
        ORDER BY last_action_at DESC LIMIT 1`,
    )
    .get(boxId) as { thread_id: string } | undefined;
  const thread = newest ? getThread(db, newest.thread_id) : undefined;
  return thread ?? latestThread(db, boxId) ?? null;
}

/**
 * Adds the tokens of one turn to a session.
 *
 * @param db The database.
 * @param sessionId The id of the session in which the user sent the prompt of the turn.
 * @param usage The `usage` of the adapter's answer to the prompt. A missing or malformed value adds nothing.
 */
export function addUsage(db: Db, sessionId: number, usage: unknown): void {
  if (typeof usage !== 'object' || usage === null) return;
  const counts = usage as Record<string, unknown>;
  const count = (key: string): number => {
    const value = counts[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  };
  db.prepare(
    `UPDATE work_sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
            cached_read_tokens = cached_read_tokens + ?, cached_write_tokens = cached_write_tokens + ?
      WHERE id = ?`,
  ).run(
    count('inputTokens'),
    count('outputTokens'),
    count('cachedReadTokens'),
    count('cachedWriteTokens'),
    sessionId,
  );
}

/**
 * Lists the sessions that started in a time range.
 *
 * @param db The database.
 * @param owner The owner of the sessions, or null for the sessions of every user.
 * @param from The start of the range, in epoch milliseconds, inclusive.
 * @param to The end of the range, in epoch milliseconds, exclusive.
 * @returns The sessions, oldest first.
 */
export function listSessions(
  db: Db,
  owner: string | null,
  from: number,
  to: number,
): WorkSession[] {
  const rows = db
    .prepare(
      `SELECT * FROM work_sessions
        WHERE (? IS NULL OR owner = ?) AND started_at >= ? AND started_at < ?
        ORDER BY started_at ASC, id ASC`,
    )
    .all(owner, owner, from, to) as WorkSessionRow[];
  return rows.map((row) => ({
    id: row.id,
    boxId: row.box_id,
    boxName: row.box_name,
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    harness: row.harness,
    startedAt: row.started_at,
    lastActionAt: row.last_action_at,
    durationMs: Math.max(row.last_action_at - row.started_at, SESSION_MIN_MS),
    prompts: JSON.parse(row.prompts) as string[],
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedReadTokens: row.cached_read_tokens,
    cachedWriteTokens: row.cached_write_tokens,
  }));
}

/**
 * Deletes the sessions whose last action is older than a time.
 *
 * @param db The database.
 * @param before The time, in epoch milliseconds.
 * @returns The number of deleted sessions.
 */
export function purgeSessions(db: Db, before: number): number {
  return db.prepare('DELETE FROM work_sessions WHERE last_action_at < ?').run(before).changes;
}

import type { WorkSession } from '../../../shared/types.ts';

/** The length of a statistics period. */
export type PeriodKind = 'day' | 'week' | 'month';

/** The attribute that groups the sessions. */
export type GroupBy = 'box' | 'thread';

/** One period in the local time zone of the browser. */
export interface Period {
  /** The first moment of the period. */
  start: Date;
  /** The first moment after the period. */
  end: Date;
}

/** The sessions of one box or one thread, and their totals. */
export interface WorkGroup {
  /** The id of the box or of the thread. */
  key: string;
  /** The name of the box or the title of the thread. */
  name: string;
  /** The name of the box of a thread group, or null for a box group. */
  boxName: string | null;
  /** The sessions, oldest first. */
  sessions: WorkSession[];
  /** The sum of the session durations, in milliseconds. */
  durationMs: number;
  /** The sum of all tokens of the sessions. */
  tokens: number;
}

/**
 * Gives the period of a kind that contains a time. A week starts on Monday.
 *
 * @param kind The length of the period.
 * @param at A time in the period.
 * @returns The period.
 */
export function periodOf(kind: PeriodKind, at: Date): Period {
  const start = new Date(at.getFullYear(), at.getMonth(), at.getDate());
  if (kind === 'week') start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  if (kind === 'month') start.setDate(1);
  return { start, end: shiftPeriod(kind, start, 1) };
}

/**
 * Moves the start of a period by a number of periods.
 *
 * @param kind The length of the period.
 * @param start The start of the period.
 * @param steps The number of periods, negative for earlier periods.
 * @returns The start of the other period.
 */
export function shiftPeriod(kind: PeriodKind, start: Date, steps: number): Date {
  const moved = new Date(start);
  if (kind === 'day') moved.setDate(moved.getDate() + steps);
  if (kind === 'week') moved.setDate(moved.getDate() + 7 * steps);
  if (kind === 'month') moved.setMonth(moved.getMonth() + steps);
  return moved;
}

/**
 * Gives the name of a period for the page header.
 *
 * @param kind The length of the period.
 * @param period The period.
 * @returns The name in the locale of the browser, for example "December 2026" for a month.
 */
export function periodLabel(kind: PeriodKind, period: Period): string {
  if (kind === 'month') {
    return period.start.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }
  const full: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' };
  if (kind === 'day') {
    return period.start.toLocaleDateString(undefined, { weekday: 'short', ...full });
  }
  const last = shiftPeriod('day', period.end, -1);
  const short: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
  return `${period.start.toLocaleDateString(undefined, short)} – ${last.toLocaleDateString(undefined, full)}`;
}

/**
 * Groups sessions by box or by thread. The group with the most time comes first.
 *
 * Work in a box without a thread forms its own thread group, named after the box.
 *
 * @param sessions The sessions.
 * @param by The attribute that groups the sessions.
 * @returns The groups.
 */
export function groupSessions(sessions: readonly WorkSession[], by: GroupBy): WorkGroup[] {
  const groups = new Map<string, WorkGroup>();
  for (const session of sessions) {
    const key = by === 'box' ? session.boxId : (session.threadId ?? `box:${session.boxId}`);
    let group = groups.get(key);
    if (!group) {
      group = { key, name: '', boxName: null, sessions: [], durationMs: 0, tokens: 0 };
      groups.set(key, group);
    }
    // The sessions come oldest first, so the names of the newest session stay.
    group.name = by === 'box' ? session.boxName : (session.threadTitle ?? session.boxName);
    group.boxName = by === 'box' ? null : session.boxName;
    group.sessions.push(session);
    group.durationMs += session.durationMs;
    group.tokens += sessionTokens(session);
  }
  return [...groups.values()].sort((a, b) => b.durationMs - a.durationMs);
}

/**
 * Gives the sum of all tokens of a session.
 *
 * @param session The session.
 * @returns The sum of the input, output and cache tokens.
 */
export function sessionTokens(session: WorkSession): number {
  return (
    session.inputTokens +
    session.outputTokens +
    session.cachedReadTokens +
    session.cachedWriteTokens
  );
}

/**
 * Formats a duration as hours and minutes.
 *
 * @param ms The duration in milliseconds.
 * @returns The text, for example "2 h 05 min" or "45 min".
 */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return `${hours} h ${String(rest).padStart(2, '0')} min`;
}

/**
 * Formats a token count in a short form.
 *
 * @param count The number of tokens.
 * @returns The text, for example "950", "12.3k" or "4.1M".
 */
export function formatTokens(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

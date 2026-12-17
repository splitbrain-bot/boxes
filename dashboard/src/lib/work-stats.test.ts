import { describe, expect, test } from 'vitest';
import type { WorkSession } from '../../../shared/types.ts';
import {
  formatDuration,
  formatTokens,
  groupSessions,
  periodOf,
  shiftPeriod,
} from './work-stats.ts';

/**
 * Builds a work session.
 *
 * @param over The fields that differ from a 30-minute session in thread t1 of box b1.
 * @returns The session.
 */
function session(over: Partial<WorkSession> = {}): WorkSession {
  return {
    id: 1,
    boxId: 'b1',
    boxName: 'website',
    threadId: 't1',
    threadTitle: 'Fix the login',
    harness: 'claude',
    startedAt: 0,
    lastActionAt: 30 * 60_000,
    durationMs: 30 * 60_000,
    prompts: [],
    inputTokens: 1,
    outputTokens: 2,
    cachedReadTokens: 3,
    cachedWriteTokens: 4,
    ...over,
  };
}

describe('periods', () => {
  test('a day starts at midnight', () => {
    const { start, end } = periodOf('day', new Date(2026, 11, 17, 15, 30));
    expect(start).toEqual(new Date(2026, 11, 17));
    expect(end).toEqual(new Date(2026, 11, 18));
  });

  test('a week starts on Monday', () => {
    expect(periodOf('week', new Date(2026, 11, 17)).start).toEqual(new Date(2026, 11, 14));
    // A Sunday belongs to the week that started six days before.
    expect(periodOf('week', new Date(2026, 11, 20)).start).toEqual(new Date(2026, 11, 14));
    expect(periodOf('week', new Date(2026, 11, 20)).end).toEqual(new Date(2026, 11, 21));
  });

  test('a month starts on its first day and steps across the year', () => {
    const { start, end } = periodOf('month', new Date(2026, 11, 17));
    expect(start).toEqual(new Date(2026, 11, 1));
    expect(end).toEqual(new Date(2027, 0, 1));
    expect(shiftPeriod('month', start, -12)).toEqual(new Date(2025, 11, 1));
  });
});

describe('groups', () => {
  const sessions = [
    session({ id: 1 }),
    session({ id: 2, threadId: 't2', threadTitle: 'Add tests', durationMs: 5 * 60_000 }),
    session({ id: 3, boxId: 'b2', boxName: 'api', threadId: 't3', durationMs: 60 * 60_000 }),
    session({ id: 4, boxId: 'b2', boxName: 'api', threadId: null, threadTitle: null }),
  ];

  test('by box sum the time and the tokens, the most time first', () => {
    const groups = groupSessions(sessions, 'box');
    expect(groups.map((g) => [g.key, g.name, g.durationMs / 60_000, g.tokens])).toEqual([
      ['b2', 'api', 90, 20],
      ['b1', 'website', 35, 20],
    ]);
  });

  test('by thread keep work without a thread apart, under the box name', () => {
    const groups = groupSessions(sessions, 'thread');
    expect(groups.map((g) => [g.key, g.name, g.boxName])).toEqual([
      ['t3', 'Fix the login', 'api'],
      ['t1', 'Fix the login', 'website'],
      ['box:b2', 'api', 'api'],
      ['t2', 'Add tests', 'website'],
    ]);
  });
});

test('durations show hours and minutes', () => {
  expect(formatDuration(45 * 60_000)).toBe('45 min');
  expect(formatDuration(125 * 60_000)).toBe('2 h 05 min');
});

test('token counts are short', () => {
  expect(formatTokens(950)).toBe('950');
  expect(formatTokens(12_345)).toBe('12.3k');
  expect(formatTokens(4_100_000)).toBe('4.1M');
});

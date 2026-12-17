import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { BackLink } from '@/components/BackLink';
import { Loading } from '@/components/Loading';
import { Notice } from '@/components/Notice';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useUp } from '@/hooks/use-up';
import { harnessLabel } from '@/lib/harness';
import {
  formatDuration,
  formatTokens,
  type GroupBy,
  groupSessions,
  type PeriodKind,
  periodLabel,
  periodOf,
  sessionTokens,
  shiftPeriod,
  type WorkGroup,
} from '@/lib/work-stats';
import type { HarnessInfo, WorkSession } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { useHarnesses } from '../stores/harnesses.ts';

/** The period lengths, in the order of the buttons. */
const PERIOD_KINDS: { kind: PeriodKind; label: string }[] = [
  { kind: 'day', label: 'Day' },
  { kind: 'week', label: 'Week' },
  { kind: 'month', label: 'Month' },
];

/** The groupings, in the order of the buttons. */
const GROUPINGS: { by: GroupBy; label: string }[] = [
  { by: 'box', label: 'By box' },
  { by: 'thread', label: 'By thread' },
];

/** Page that shows the work sessions of a day, a week or a month, grouped by box or by thread. */
export function Stats() {
  /** Goes back to the box list. */
  const up = useUp('/');
  const { harnesses } = useHarnesses();
  const [kind, setKind] = useState<PeriodKind>('week');
  const [at, setAt] = useState(() => new Date());
  const [by, setBy] = useState<GroupBy>('box');
  const [sessions, setSessions] = useState<WorkSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const period = useMemo(() => periodOf(kind, at), [kind, at]);
  const groups = useMemo(() => groupSessions(sessions ?? [], by), [sessions, by]);
  const isCurrent = period.end.getTime() > Date.now();

  useEffect(() => {
    let stale = false;
    setSessions(null);
    api.listWorkSessions(period.start, period.end).then(
      (loaded) => {
        if (stale) return;
        setSessions(loaded);
        setError(null);
      },
      (err: Error) => {
        if (!stale) setError(err.message);
      },
    );
    return () => {
      stale = true;
    };
  }, [period]);

  const total = groups.reduce((sum, group) => sum + group.durationMs, 0);
  const tokens = groups.reduce((sum, group) => sum + group.tokens, 0);

  return (
    <div className="flex flex-col gap-4">
      <BackLink up={up} label="Boxes" />

      <h1 className="text-xl font-semibold">Statistics</h1>

      <p className="text-sm text-muted-foreground">
        A session is the time that you work in one thread. Prompts, permission answers, cancels and
        option changes count as work. Terminal input and the review count for the thread of the box
        that you used last. A gap of more than 15 minutes ends a session. Each session counts at
        least 5 minutes.
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <fieldset className="flex gap-1">
          <legend className="sr-only">Period</legend>
          {PERIOD_KINDS.map((option) => (
            <Button
              key={option.kind}
              size="sm"
              variant={kind === option.kind ? 'default' : 'outline'}
              aria-pressed={kind === option.kind}
              onClick={() => setKind(option.kind)}
            >
              {option.label}
            </Button>
          ))}
        </fieldset>
        <fieldset className="flex gap-1">
          <legend className="sr-only">Grouping</legend>
          {GROUPINGS.map((option) => (
            <Button
              key={option.by}
              size="sm"
              variant={by === option.by ? 'default' : 'outline'}
              aria-pressed={by === option.by}
              onClick={() => setBy(option.by)}
            >
              {option.label}
            </Button>
          ))}
        </fieldset>
      </div>

      <div className="flex items-center justify-between gap-2">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Previous period"
          title="Previous period"
          onClick={() => setAt(shiftPeriod(kind, period.start, -1))}
        >
          <ChevronLeft />
        </Button>
        <span className="font-medium">{periodLabel(kind, period)}</span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Next period"
          title="Next period"
          disabled={isCurrent}
          onClick={() => setAt(shiftPeriod(kind, period.start, 1))}
        >
          <ChevronRight />
        </Button>
      </div>

      {error ? <Notice className="rounded-md border px-3 py-2">{error}</Notice> : null}

      {sessions === null && !error ? <Loading className="py-8 text-center" /> : null}

      {sessions !== null && sessions.length === 0 ? (
        <div className="py-8 text-center text-sm text-muted-foreground">
          No work sessions in this period.
        </div>
      ) : null}

      {sessions !== null && sessions.length > 0 ? (
        <>
          <div className="flex items-baseline justify-between gap-2 border-b pb-2 text-sm">
            <span className="font-medium">Total</span>
            <span className="text-muted-foreground">
              {sessions.length} {sessions.length === 1 ? 'session' : 'sessions'} ·{' '}
              {formatTokens(tokens)} tokens ·{' '}
              <span className="font-medium text-foreground">{formatDuration(total)}</span>
            </span>
          </div>
          {groups.map((group) => (
            <GroupCard
              key={group.key}
              group={group}
              by={by}
              withDate={kind !== 'day'}
              harnesses={harnesses ?? []}
            />
          ))}
        </>
      ) : null}
    </div>
  );
}

/**
 * One box or thread with its totals. A click opens or closes the list of its sessions.
 *
 * @param group The sessions and the totals of the box or the thread.
 * @param by The grouping of the page.
 * @param withDate True when a session line must show its date.
 * @param harnesses The harnesses of the deployment, for the agent names.
 */
function GroupCard({
  group,
  by,
  withDate,
  harnesses,
}: {
  group: WorkGroup;
  by: GroupBy;
  withDate: boolean;
  harnesses: readonly HarnessInfo[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <Card className="gap-0 p-0">
      <button
        type="button"
        className="flex w-full items-center gap-3 p-4 text-left"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <ChevronDown
          className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? '' : '-rotate-90'}`}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium">{group.name}</span>
          <span className="text-xs text-muted-foreground">
            {group.boxName ? `${group.boxName} · ` : ''}
            {group.sessions.length} {group.sessions.length === 1 ? 'session' : 'sessions'} ·{' '}
            {formatTokens(group.tokens)} tokens
          </span>
        </span>
        <span className="shrink-0 font-medium">{formatDuration(group.durationMs)}</span>
      </button>
      {open ? (
        <ul className="flex flex-col gap-3 border-t px-4 py-3">
          {group.sessions.map((session) => (
            <SessionLine
              key={session.id}
              session={session}
              showTitle={by === 'box'}
              withDate={withDate}
              agent={harnessLabel(harnesses, session.harness) ?? session.harness}
            />
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

/**
 * One session with its times, its agent and its prompt lines.
 *
 * @param session The session.
 * @param showTitle True when the line must name the thread.
 * @param withDate True when the line must show the date.
 * @param agent The name of the agent, or null for work in a box without a thread.
 */
function SessionLine({
  session,
  showTitle,
  withDate,
  agent,
}: {
  session: WorkSession;
  showTitle: boolean;
  withDate: boolean;
  agent: string | null;
}) {
  const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
  const start = new Date(session.startedAt);
  const date = withDate
    ? `${start.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}, `
    : '';
  const times = `${date}${start.toLocaleTimeString(undefined, time)} – ${new Date(
    session.lastActionAt,
  ).toLocaleTimeString(undefined, time)}`;
  const facts = [
    showTitle ? (session.threadTitle ?? 'No thread') : null,
    agent,
    `${formatTokens(sessionTokens(session))} tokens`,
  ].filter((fact) => fact !== null);

  return (
    <li className="flex flex-col gap-1 text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <span>{times}</span>
        <span className="shrink-0">{formatDuration(session.durationMs)}</span>
      </div>
      <div className="text-xs text-muted-foreground">{facts.join(' · ')}</div>
      {session.prompts.length > 0 ? (
        <ul className="list-disc pl-5 text-xs text-muted-foreground">
          {session.prompts.map((prompt, index) => (
            // A session can hold the same prompt line twice.
            // biome-ignore lint/suspicious/noArrayIndexKey: the list never changes order.
            <li key={index} className="break-words">
              {prompt}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

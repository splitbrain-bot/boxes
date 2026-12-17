import { Bot, ChartColumn, KeyRound, Plus, Shield } from 'lucide-react';
import { useEffect } from 'react';
import { Link } from 'react-router';
import { BoxCard } from '@/components/BoxCard';
import { ListFooter } from '@/components/ListFooter';
import { Loading } from '@/components/Loading';
import { Notice } from '@/components/Notice';
import { PushToggle } from '@/components/PushToggle';
import { Button } from '@/components/ui/button';
import { startPolling, useBoxes } from '../stores/boxes.ts';

/** Home page that shows every box as a card. */
export function BoxList() {
  const { boxes, images, user, error, loading } = useBoxes();

  // Polls the box list only while this page is mounted. Other views watch one box.
  useEffect(() => startPolling(), []);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="shrink-0">
            <img src="/logo.svg" alt="Boxes" className="size-7" />
          </h1>
          {/* The name tells which account is in use. */}
          {user ? (
            <span className="truncate text-sm text-muted-foreground" title={user}>
              {user}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <PushToggle />
          <Button asChild size="sm" variant="ghost">
            <Link to="/stats" aria-label="Statistics" title="Statistics">
              <ChartColumn />
            </Link>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <Link to="/agents" aria-label="Agent sets" title="Agent sets">
              <Bot />
            </Link>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <Link to="/egress" aria-label="Egress profiles" title="Egress profiles">
              <Shield />
            </Link>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <Link
              to="/settings"
              aria-label="Authentication settings"
              title="Authentication settings"
            >
              <KeyRound />
            </Link>
          </Button>
          <Button asChild size="sm">
            <Link to="/new">
              <Plus />
              New
            </Link>
          </Button>
        </div>
      </div>

      {error ? <Notice className="rounded-md border px-3 py-2">{error}</Notice> : null}

      {loading && boxes.length === 0 ? <Loading className="py-8 text-center" /> : null}

      {/* A failed poll says nothing about the count, so the empty note waits for success. */}
      {!loading && !error && boxes.length === 0 ? (
        <div className="py-8 text-center text-sm text-muted-foreground">
          No boxes yet. Create one to get started.
        </div>
      ) : null}

      {boxes.map((s) => (
        <BoxCard key={s.id} box={s} />
      ))}

      <ListFooter images={images} />
    </div>
  );
}

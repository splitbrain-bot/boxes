/** The upstream CAs section of the egress profiles page. */
import { Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Loading } from '@/components/Loading';
import { Notice } from '@/components/Notice';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { UpstreamCaBody, UpstreamCaSummary } from '../../../shared/types.ts';
import { api } from '../api.ts';

/** The list of the upstream CAs of the user, with its own add button, dialog and errors. */
export function UpstreamCaSection() {
  const [cas, setCas] = useState<UpstreamCaSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ ca: UpstreamCaSummary | null } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<UpstreamCaSummary | null>(null);

  /** Reads the list of CAs. */
  const load = useCallback(async (): Promise<void> => {
    try {
      setCas(await api.listUpstreamCas());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Runs one mutation, then reloads the list.
   *
   * @returns True when the mutation succeeded.
   */
  const act = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium">Upstream CAs</h2>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setEditing({ ca: null })}
        >
          <Plus />
          Add
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Private certificate authorities, e.g., of a Kubernetes API server or an internal MCP server.
        The egress proxy trusts the CA of a host in addition to the public authorities, in requests
        from all your boxes. The OAuth login of an MCP server on the host also trusts it.
      </p>

      {error && !editing ? <Notice className="rounded-md border px-3 py-2">{error}</Notice> : null}

      {cas === null ? <Loading className="py-2 text-center" /> : null}
      {cas?.length === 0 ? <p className="py-2 text-sm text-muted-foreground">None.</p> : null}

      {cas?.map((ca) => (
        <div key={ca.host} className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
          <ShieldCheck className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{ca.host}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Edit ${ca.host}`}
            title={`Edit ${ca.host}`}
            disabled={busy}
            onClick={() => setEditing({ ca })}
          >
            <Pencil />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Delete ${ca.host}`}
            title={`Delete ${ca.host}`}
            className="text-danger"
            disabled={busy}
            onClick={() => setConfirmDelete(ca)}
          >
            <Trash2 />
          </Button>
        </div>
      ))}

      {editing ? (
        <UpstreamCaDialog
          ca={editing.ca}
          busy={busy}
          error={error}
          onCancel={() => {
            setEditing(null);
            setError(null);
          }}
          onSave={async (body) => {
            if (await act(() => api.putUpstreamCa(body))) setEditing(null);
          }}
        />
      ) : null}

      {confirmDelete ? (
        <ConfirmDialog
          title={`Delete the upstream CA of ${confirmDelete.host}?`}
          description="The egress proxy and the OAuth login then check the host against the public authorities only."
          confirmLabel="Delete"
          danger
          busy={busy}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() =>
            void act(async () => {
              await api.deleteUpstreamCa(confirmDelete.host);
              setConfirmDelete(null);
            })
          }
        />
      ) : null}
    </Card>
  );
}

/**
 * Dialog that edits the upstream CA of one host pattern. The host is fixed once the CA exists.
 *
 * @param ca The CA to edit, or null for a new CA.
 * @param busy True while a save runs, which disables the buttons.
 * @param error The error of the last save, or null.
 * @param onCancel Closes the dialog without a save.
 * @param onSave Saves the CA.
 */
function UpstreamCaDialog({
  ca,
  busy,
  error,
  onCancel,
  onSave,
}: {
  ca: UpstreamCaSummary | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (body: UpstreamCaBody) => void;
}) {
  const [host, setHost] = useState(ca?.host ?? '');
  const [cert, setCert] = useState(ca?.cert ?? '');
  const ready = host.trim() !== '' && cert.trim() !== '';

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{ca ? `Edit upstream CA of ${ca.host}` : 'New upstream CA'}</DialogTitle>
          <DialogDescription>
            A private certificate authority for one host pattern.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && ready) onSave({ host: host.trim(), cert });
          }}
        >
          {error ? <Notice className="rounded-md border px-3 py-2">{error}</Notice> : null}

          <div className="flex flex-col gap-2">
            <Label htmlFor="upstream-ca-host">Host</Label>
            <Input
              id="upstream-ca-host"
              className="font-mono"
              placeholder="k8s.internal:6443, *.internal"
              value={host}
              disabled={ca !== null}
              onChange={(e) => setHost(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              An exact name or a name that starts with <code>*.</code>. A host without a port
              matches the ports 80 and 443.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="upstream-ca-cert">Certificate</Label>
            <Textarea
              id="upstream-ca-cert"
              className="max-h-60 font-mono text-xs md:text-xs"
              placeholder="-----BEGIN CERTIFICATE-----"
              value={cert}
              onChange={(e) => setCert(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">One or more certificates, as PEM.</p>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !ready}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

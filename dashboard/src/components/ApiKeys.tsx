/** The API keys section of the set editor. */
import { KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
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
import type { ApiKeyBody, ApiKeySummary } from '../../../shared/types.ts';

/**
 * The list of API keys, with its own add button.
 *
 * @param keys The keys of the set.
 * @param overridden The names of the keys in this set that replace a key of the global set.
 * @param busy True while a change runs, which disables the buttons.
 * @param onAdd Opens the dialog for a new key.
 * @param onEdit Opens the dialog for an existing key.
 * @param onDelete Asks to delete a key.
 */
export function ApiKeySection({
  keys,
  overridden,
  busy,
  onAdd,
  onEdit,
  onDelete,
}: {
  keys: ApiKeySummary[];
  overridden: Set<string>;
  busy: boolean;
  onAdd: () => void;
  onEdit: (key: ApiKeySummary) => void;
  onDelete: (key: ApiKeySummary) => void;
}) {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium">API keys</h2>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Add API key"
          disabled={busy}
          onClick={onAdd}
        >
          <Plus />
          Add
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        API keys for other services, e.g., OpenRouter. The named environment variable holds a
        placeholder in each box with this set, and the egress proxy replaces it with the key in
        requests to the given hosts. A change takes effect in a box at its next start.
      </p>
      <p className="text-xs text-muted-foreground">
        The opencode agent runs on these keys. It offers the models of each provider whose key it
        finds under the usual variable name, e.g., <code>OPENROUTER_API_KEY</code>.
      </p>

      {keys.length === 0 ? (
        <p className="py-2 text-sm text-muted-foreground">None in this set.</p>
      ) : null}

      {keys.map((key) => (
        <div key={key.name} className="flex items-start gap-2 rounded-md border px-3 py-2 text-sm">
          <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="truncate font-mono text-xs">{key.name}</span>
            <span className="truncate text-xs text-muted-foreground">
              {[key.hosts.join(', '), key.account ? `ends ${key.account}` : 'stored'].join(' · ')}
            </span>
            {overridden.has(key.name) ? (
              <span className="text-xs text-muted-foreground">replaces the global one</span>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Edit ${key.name}`}
            title={`Edit ${key.name}`}
            disabled={busy}
            onClick={() => onEdit(key)}
          >
            <Pencil />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Delete ${key.name}`}
            title={`Delete ${key.name}`}
            className="text-danger"
            disabled={busy}
            onClick={() => onDelete(key)}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
    </Card>
  );
}

/**
 * Dialog that edits one API key.
 *
 * The name is fixed once the key exists. The key field starts empty, and an
 * empty field keeps the stored key.
 *
 * @param apiKey The key to edit, or null for a new key.
 * @param busy True while a save runs, which disables the buttons.
 * @param error The error of the last save, or null.
 * @param onCancel Closes the dialog without a save.
 * @param onSave Saves the key.
 */
export function ApiKeyDialog({
  apiKey,
  busy,
  error,
  onCancel,
  onSave,
}: {
  apiKey: ApiKeySummary | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (body: ApiKeyBody) => void;
}) {
  const [name, setName] = useState(apiKey?.name ?? '');
  const [hosts, setHosts] = useState(apiKey?.hosts.join(', ') ?? '');
  const [secret, setSecret] = useState('');
  const ready = name.trim() !== '' && hosts.trim() !== '' && (apiKey || secret.trim() !== '');

  /** Sends the key in the form. */
  const save = (): void => {
    onSave({
      name: name.trim(),
      hosts: hosts.split(/[\s,]+/).filter((h) => h !== ''),
      ...(secret.trim() ? { secret: secret.trim() } : {}),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{apiKey ? `Edit API key ${apiKey.name}` : 'New API key'}</DialogTitle>
          <DialogDescription>A key that the egress proxy puts into requests.</DialogDescription>
        </DialogHeader>

        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && ready) save();
          }}
        >
          {error ? <Notice className="rounded-md border px-3 py-2">{error}</Notice> : null}

          <div className="flex flex-col gap-2">
            <Label htmlFor="api-key-name">Environment variable</Label>
            <Input
              id="api-key-name"
              className="font-mono"
              placeholder="OPENROUTER_API_KEY"
              value={name}
              disabled={apiKey !== null}
              onChange={(e) => setName(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {apiKey
                ? 'The name is fixed once the key exists. Delete the key and add it again to change it.'
                : 'A key of this set replaces a global key with the same name.'}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="api-key-hosts">Hosts</Label>
            <Input
              id="api-key-hosts"
              placeholder="openrouter.ai, *.example.com"
              value={hosts}
              onChange={(e) => setHosts(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              A host without a port matches the ports 80 and 443. For a different port, add it to
              the host, e.g., <code>mcp.example.com:8443</code>.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="api-key-secret">Key</Label>
            <Input
              id="api-key-secret"
              type="password"
              autoComplete="off"
              className="font-mono"
              placeholder={apiKey ? 'Leave empty to keep the stored key' : 'sk-…'}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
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

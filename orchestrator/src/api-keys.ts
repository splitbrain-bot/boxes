/**
 * API keys of the agent sets, for services without a credential in Boxes.
 *
 * In each box that gets a key from its agent sets, the environment variable with the name of the key holds a
 * placeholder. The egress proxy replaces the placeholder with the key in each header of a request to a host of the
 * key.
 */

import { randomInt } from 'node:crypto';
import type { ApiKeySummary } from '../../shared/types.ts';
import { reservedEnvNames } from './boxenv.ts';
import { accountOf } from './credentials.ts';
import type { Db } from './db.ts';
import { HttpError } from './http-error.ts';

/** One row of the agent_api_keys table, with its hosts parsed. */
export interface ApiKeyRow {
  /** The agent set of the key. */
  set_id: string;
  /** The environment variable that holds the placeholder in each box that gets the key. */
  name: string;
  /** The hosts where the egress proxy puts in the key, as allowlist patterns. */
  hosts: string[];
  /** The key, stored unencrypted, because the orchestrator gives it to the egress proxy. */
  secret: string;
  /**
   * The value in the environment of a box in place of the key. It is the
   * prefix of the key, followed by random characters. The random part has the
   * length of the rest of the key, but at least {@link MIN_RANDOM} characters.
   * It stays while the key keeps its shape, so a box created with it keeps working.
   */
  placeholder: string;
  /** Epoch milliseconds of the first store. */
  created_at: number;
  /** Epoch milliseconds of the last write. */
  updated_at: number;
}

/** A key with the owner of its set, for the egress policy. */
export interface ApiKeyEntry extends ApiKeyRow {
  /** The username of the owner of the set, or the empty user. */
  owner: string;
}

/** The maximum number of API keys in one set. */
const MAX_API_KEYS = 20;

/** The pattern of a shell-safe environment variable name. */
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The pattern of an exact hostname, or of a hostname with a wildcard for the
 * first label. An optional port follows the hostname, as in `mcp.example.com:8443`.
 */
const HOST_PATTERN =
  /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[1-9][0-9]{0,4})?$/;

/**
 * The pattern of the prefix of a key that a placeholder copies. The prefix is a
 * series of segments of up to eight lowercase letters or digits, each followed
 * by a dash or an underscore, like `sk-or-v1-`. The limit keeps the random part
 * of a key out of its placeholder.
 */
const PREFIX_PATTERN = /^(?:[a-z0-9]{1,8}[-_])*/;

/** The minimum number of random characters in a placeholder. */
const MIN_RANDOM = 16;

/** The characters of the random part of a placeholder. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** The raw row as SQLite returns it, with the hosts still JSON. */
type StoredRow<T extends ApiKeyRow = ApiKeyRow> = Omit<T, 'hosts'> & { hosts: string };

/** The store of the agent_api_keys table. */
export class ApiKeyStore {
  /**
   * @param db The database that holds the agent_api_keys table.
   * @param onChange The function that the store calls after each write.
   */
  constructor(
    /** The database that holds the agent_api_keys table. */
    private readonly db: Db,
    /** The function that the store calls after each write. */
    private readonly onChange: () => void,
  ) {}

  /**
   * Gives one key of a set.
   *
   * @param setId The set.
   * @param name The environment variable name of the key.
   * @returns The key, or undefined when no key has this name.
   */
  get(setId: string, name: string): ApiKeyRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM agent_api_keys WHERE set_id = ? AND name = ?')
      .get(setId, name) as StoredRow | undefined;
    return row ? parse(row) : undefined;
  }

  /**
   * Lists the keys of a set.
   *
   * @param setId The set.
   * @returns The keys, sorted by name.
   */
  list(setId: string): ApiKeyRow[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_api_keys WHERE set_id = ? ORDER BY name')
      .all(setId) as StoredRow[];
    return rows.map(parse);
  }

  /**
   * Lists the keys of every set, for the egress policy.
   *
   * @returns The keys with the owners of their sets, sorted by owner, set and name.
   */
  listAll(): ApiKeyEntry[] {
    const rows = this.db
      .prepare(
        `SELECT k.*, a.owner AS owner FROM agent_api_keys k JOIN agent_sets a ON a.id = k.set_id
          ORDER BY a.owner, k.set_id, k.name`,
      )
      .all() as StoredRow<ApiKeyEntry>[];
    return rows.map(parse);
  }

  /**
   * Stores a key of a set under a variable name, replacing the one stored there.
   *
   * Without a secret, the stored key stays and only its hosts change. A new
   * key gets a new placeholder when its prefix or its length differs from
   * the old one, so the placeholder keeps the shape of the key.
   *
   * @param setId The set.
   * @param name The environment variable name of the key.
   * @param hosts The hosts of the key, as exact hostnames or `*.` wildcards, each with an
   *   optional port.
   * @param secret The key, or undefined to keep the stored key.
   * @returns The stored row.
   * @throws {HttpError} A 400 when the name, a host or the secret is not valid, or when the set is full.
   */
  put(
    setId: string,
    name: string,
    hosts: readonly string[],
    secret: string | undefined,
  ): ApiKeyRow {
    if (!NAME_PATTERN.test(name)) {
      throw new HttpError(400, `${name} is not a valid environment variable name`);
    }
    if (reservedEnvNames().has(name)) {
      throw new HttpError(400, `${name} is set by Boxes itself`);
    }
    const patterns = [...new Set(hosts.map((h) => h.trim().toLowerCase()))].filter((h) => h);
    if (patterns.length === 0) throw new HttpError(400, 'hosts: name at least one host');
    for (const pattern of patterns) {
      if (!HOST_PATTERN.test(pattern) || Number(pattern.split(':')[1] ?? 0) > 65535) {
        throw new HttpError(400, `hosts: ${pattern} is not a hostname or a *. wildcard`);
      }
    }

    const existing = this.get(setId, name);
    const key = secret ?? existing?.secret;
    if (!key) throw new HttpError(400, 'secret: must not be empty');
    if (!existing && this.list(setId).length >= MAX_API_KEYS) {
      throw new HttpError(400, `A set holds at most ${MAX_API_KEYS} API keys`);
    }
    const keepPlaceholder = existing !== undefined && sameShape(existing.secret, key);

    const now = Date.now();
    const row: ApiKeyRow = {
      set_id: setId,
      name,
      hosts: patterns,
      secret: key,
      placeholder: keepPlaceholder ? existing.placeholder : placeholderFor(key),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO agent_api_keys (set_id, name, hosts, secret, placeholder, created_at, updated_at)
         VALUES (@set_id, @name, @hosts, @secret, @placeholder, @created_at, @updated_at)
         ON CONFLICT(set_id, name) DO UPDATE SET
           hosts = excluded.hosts, secret = excluded.secret,
           placeholder = excluded.placeholder, updated_at = excluded.updated_at`,
      )
      .run({ ...row, hosts: JSON.stringify(row.hosts) });
    this.onChange();
    return row;
  }

  /**
   * Removes a key of a set.
   *
   * @param setId The set.
   * @param name The environment variable name of the key.
   * @throws {HttpError} A 404 when the set has no key with this name.
   */
  remove(setId: string, name: string): void {
    const info = this.db
      .prepare('DELETE FROM agent_api_keys WHERE set_id = ? AND name = ?')
      .run(setId, name);
    if (info.changes === 0) throw new HttpError(404, `No API key named ${name}`);
    this.onChange();
  }

  /**
   * Makes the form of a key that the API reports. It holds only the last characters of the secret.
   *
   * @param row The stored key.
   * @returns The summary.
   */
  summarize(row: ApiKeyRow): ApiKeySummary {
    return {
      name: row.name,
      hosts: row.hosts,
      account: accountOf(row.secret),
      updatedAt: row.updated_at,
    };
  }
}

/**
 * Parses the hosts of a stored row.
 *
 * @param row The raw row.
 * @returns The row with its hosts as an array.
 */
function parse<T extends ApiKeyRow>(row: StoredRow<T>): T {
  return { ...row, hosts: JSON.parse(row.hosts) as string[] } as T;
}

/**
 * Gives the prefix of a key that its placeholder copies.
 *
 * @param secret The key.
 * @returns The prefix, or an empty string.
 */
function prefixOf(secret: string): string {
  return PREFIX_PATTERN.exec(secret)?.[0] ?? '';
}

/**
 * Checks if two keys have the same prefix and the same length.
 *
 * @param a The first key.
 * @param b The second key.
 * @returns True when the shapes are the same.
 */
function sameShape(a: string, b: string): boolean {
  return a.length === b.length && prefixOf(a) === prefixOf(b);
}

/**
 * Makes a new placeholder for a key. The placeholder is the prefix of the key,
 * followed by random characters up to the length of the key, but at least
 * {@link MIN_RANDOM} random characters.
 *
 * @param secret The key.
 * @returns The placeholder.
 */
export function placeholderFor(secret: string): string {
  const prefix = prefixOf(secret);
  const length = Math.max(secret.length - prefix.length, MIN_RANDOM);
  let random = '';
  for (let i = 0; i < length; i++) random += ALPHABET[randomInt(ALPHABET.length)];
  return prefix + random;
}

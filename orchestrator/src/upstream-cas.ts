/**
 * The private certificate authorities that a user adds for host patterns.
 *
 * The egress proxy trusts the CA of a host, in addition to the public CAs, in requests from the boxes of the user. The
 * OAuth login of an MCP server of the user also trusts it.
 */

import { X509Certificate } from 'node:crypto';
import { hostMatches, hostPatternProblem } from '../../shared/hosts.ts';
import type { UpstreamCaSummary } from '../../shared/types.ts';
import type { Db } from './db.ts';
import { HttpError } from './http-error.ts';

/** One row of the upstream_cas table. */
export interface UpstreamCaRow {
  /** The username of the owner, or the empty user. */
  owner: string;
  /** The host pattern, as an exact name or a `*.` wildcard, with an optional port. */
  host: string;
  /** One or more certificates, as PEM. */
  cert: string;
  /** Epoch milliseconds of the first store. */
  created_at: number;
  /** Epoch milliseconds of the last write. */
  updated_at: number;
}

/** The maximum length of the PEM text of one upstream CA. */
const MAX_PEM = 65_536;

/** The pattern of one PEM certificate. */
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/**
 * Checks the PEM text of an upstream CA that a user entered.
 *
 * @param pem The PEM text. Text around the certificates is allowed, e.g., the output of openssl.
 * @returns The certificates, one after another, or an empty string for an empty text.
 * @throws {HttpError} A 400 when the text is too long, holds no certificate, or holds a certificate that does not
 *   parse.
 */
export function parseUpstreamCa(pem: string): string {
  if (pem.trim() === '') return '';
  if (pem.length > MAX_PEM) {
    throw new HttpError(400, `upstreamCa: longer than ${MAX_PEM} characters`);
  }
  const blocks = pem.match(PEM_CERTIFICATE) ?? [];
  if (blocks.length === 0) throw new HttpError(400, 'upstreamCa: holds no PEM certificate');
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch (err) {
      throw new HttpError(
        400,
        `upstreamCa: a certificate does not parse: ${(err as Error).message}`,
      );
    }
  }
  return `${blocks.join('\n')}\n`;
}

/** The store of the upstream_cas table. */
export class UpstreamCaStore {
  /**
   * @param db The database that holds the upstream_cas table.
   * @param onChange The function that the store calls after each write.
   */
  constructor(
    /** The database that holds the upstream_cas table. */
    private readonly db: Db,
    /** The function that the store calls after each write. */
    private readonly onChange: () => void,
  ) {}

  /**
   * Lists the upstream CAs of a user.
   *
   * @param owner The user.
   * @returns The rows, sorted by host.
   */
  list(owner: string): UpstreamCaRow[] {
    return this.db
      .prepare('SELECT * FROM upstream_cas WHERE owner = ? ORDER BY host')
      .all(owner) as UpstreamCaRow[];
  }

  /**
   * Lists the upstream CAs of every user, for the egress policy.
   *
   * @returns The rows, sorted by owner and host.
   */
  listAll(): UpstreamCaRow[] {
    return this.db
      .prepare('SELECT * FROM upstream_cas ORDER BY owner, host')
      .all() as UpstreamCaRow[];
  }

  /**
   * Gives the upstream CA of a user that the egress proxy trusts for a host and a port.
   *
   * @param owner The user.
   * @param host The hostname or IP literal.
   * @param port The destination port.
   * @returns The CA as PEM, or null when no host pattern of the user matches.
   */
  forHost(owner: string, host: string, port: number): string | null {
    return this.list(owner).find((row) => hostMatches(host, port, row.host))?.cert ?? null;
  }

  /**
   * Sets the upstream CA of a host pattern of a user.
   *
   * @param owner The user.
   * @param host The host pattern, as an exact name or a `*.` wildcard, with an optional port.
   * @param pem The CA as PEM.
   * @returns The stored row.
   * @throws {HttpError} A 400 when the host pattern or the PEM text is not valid.
   */
  put(owner: string, host: string, pem: string): UpstreamCaRow {
    const pattern = host.trim().toLowerCase();
    if (pattern === '') throw new HttpError(400, 'host: must not be empty');
    const problem = hostPatternProblem(pattern);
    if (problem !== null) throw new HttpError(400, `host: ${problem}`);
    const cert = parseUpstreamCa(pem);
    if (cert === '') throw new HttpError(400, 'cert: must not be empty');

    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO upstream_cas (owner, host, cert, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner, host) DO UPDATE SET
           cert = excluded.cert, updated_at = excluded.updated_at`,
      )
      .run(owner, pattern, cert, now, now);
    this.onChange();
    return this.db
      .prepare('SELECT * FROM upstream_cas WHERE owner = ? AND host = ?')
      .get(owner, pattern) as UpstreamCaRow;
  }

  /**
   * Removes the upstream CA of a host pattern of a user.
   *
   * @param owner The user.
   * @param host The host pattern.
   * @throws {HttpError} A 404 when the user has no upstream CA for the host pattern.
   */
  remove(owner: string, host: string): void {
    const info = this.db
      .prepare('DELETE FROM upstream_cas WHERE owner = ? AND host = ?')
      .run(owner, host.trim().toLowerCase());
    if (info.changes === 0) throw new HttpError(404, `No upstream CA for ${host}`);
    this.onChange();
  }

  /**
   * Makes the form of an upstream CA that the API reports.
   *
   * @param row The stored row.
   * @returns The summary.
   */
  summarize(row: UpstreamCaRow): UpstreamCaSummary {
    return { host: row.host, cert: row.cert, updatedAt: row.updated_at };
  }
}

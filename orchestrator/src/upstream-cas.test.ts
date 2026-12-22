import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCACertificate } from 'mockttp';
import { afterEach, beforeAll, beforeEach, test } from 'vitest';
import { AgentStore } from './agents.ts';
import { type Db, openDb } from './db.ts';
import { HttpError } from './http-error.ts';
import { parseUpstreamCa, UpstreamCaStore } from './upstream-cas.ts';

/** The temporary data directory of each test. */
let dir: string;
/** The database of each test. */
let db: Db;
/** The store under test. */
let cas: UpstreamCaStore;
/** The number of calls of the change callback. */
let changes: number;
/** A CA certificate as PEM. */
let caOne: string;
/** Another CA certificate as PEM. */
let caTwo: string;

beforeAll(async () => {
  caOne = (await generateCACertificate({ subject: { commonName: 'CA one' } })).cert.trim();
  caTwo = (await generateCACertificate({ subject: { commonName: 'CA two' } })).cert.trim();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'boxes-upstream-cas-'));
  db = openDb(dir);
  changes = 0;
  cas = new UpstreamCaStore(db, () => {
    changes += 1;
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Checks that a function throws an HttpError with the status 400.
 *
 * @param fn The function to call.
 */
function assertBadRequest(fn: () => unknown): void {
  assert.throws(fn, (err: unknown) => err instanceof HttpError && err.statusCode === 400);
}

test('a PEM text gives its certificates, without the text around them', () => {
  assert.equal(
    parseUpstreamCa(`subject=CN = CA one\n${caOne}\n\n${caTwo}\n`),
    `${caOne}\n${caTwo}\n`,
  );
  assert.equal(parseUpstreamCa('  \n'), '');
});

test('a PEM text without a valid certificate is refused', () => {
  assertBadRequest(() => parseUpstreamCa('not a certificate'));
  assertBadRequest(() =>
    parseUpstreamCa('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'),
  );
  assertBadRequest(() => parseUpstreamCa(`${caOne}\n${'#'.repeat(70_000)}`));
});

test('a CA is stored under its host pattern in lower case, and a new save replaces it', () => {
  const row = cas.put('', ' K8S.Internal:6443 ', caOne);
  assert.equal(row.host, 'k8s.internal:6443');
  assert.equal(row.cert, `${caOne}\n`);
  assert.deepEqual(cas.summarize(row), {
    host: 'k8s.internal:6443',
    cert: `${caOne}\n`,
    updatedAt: row.updated_at,
  });

  cas.put('', 'k8s.internal:6443', caTwo);
  assert.deepEqual(
    cas.list('').map((ca) => [ca.host, ca.cert]),
    [['k8s.internal:6443', `${caTwo}\n`]],
  );
  assert.equal(changes, 2);
});

test('a CA needs a valid host pattern and a certificate', () => {
  assertBadRequest(() => cas.put('', '', caOne));
  assertBadRequest(() => cas.put('', '*', caOne));
  assertBadRequest(() => cas.put('', 'api.*.internal', caOne));
  assertBadRequest(() => cas.put('', 'k8s.internal:70000', caOne));
  assertBadRequest(() => cas.put('', 'k8s.internal', ''));
  assertBadRequest(() => cas.put('', 'k8s.internal', 'not a certificate'));
  assert.deepEqual(cas.list(''), []);
  assert.equal(changes, 0);
});

test('removing a CA forgets it, and an unknown host is a 404', () => {
  cas.put('', 'k8s.internal', caOne);
  cas.remove('', 'K8S.internal');

  assert.deepEqual(cas.list(''), []);
  assert.throws(
    () => cas.remove('', 'k8s.internal'),
    (err: unknown) => err instanceof HttpError && err.statusCode === 404,
  );
});

test('a host and a port find the CA of a matching host pattern', () => {
  cas.put('', '*.internal', caOne);
  cas.put('', 'k8s.example:6443', caTwo);

  assert.equal(cas.forHost('', 'mcp.internal', 443), `${caOne}\n`);
  assert.equal(cas.forHost('', 'mcp.internal', 8443), null);
  assert.equal(cas.forHost('', 'a.b.internal', 443), null);
  assert.equal(cas.forHost('', 'k8s.example', 6443), `${caTwo}\n`);
  assert.equal(cas.forHost('', 'k8s.example', 443), null);
});

test('a CA belongs to its user', () => {
  cas.put('alice', 'k8s.internal', caOne);

  assert.deepEqual(cas.list('bob'), []);
  assert.equal(cas.forHost('bob', 'k8s.internal', 443), null);
  assert.equal(cas.listAll().length, 1);
});

test('a CA stays when the set with an MCP server on its host is deleted', () => {
  const agents = new AgentStore(db, dir);
  const extra = agents.createSet('', 'Extra').id;
  agents.putMcpServer('', extra, {
    name: 'docs',
    url: 'https://mcp.internal/mcp',
    auth: 'none',
    headers: [],
  });
  cas.put('', 'mcp.internal', caOne);

  agents.deleteSet('', extra);
  assert.equal(cas.list('').length, 1);
});

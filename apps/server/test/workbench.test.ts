import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '../src/agent/agent.js';
import { makeApp } from '../src/app.js';
import type { ActiveConnection } from '../src/connections/store.js';
import { classify } from '../src/db/dialect/sql.js';

test('classifies one SQL statement using the connection dialect', () => {
  assert.equal(classify("SELECT ';' AS value; -- comment", 'mysql'), 'SELECT');
  assert.equal(classify('WITH x AS (SELECT 1) UPDATE users SET enabled = 0', 'postgresql'), 'UPDATE');
  assert.equal(classify('SELECT $$x;y$$', 'postgresql'), 'SELECT');
  assert.equal(classify('CREATE TABLE "new" (id integer)', 'dm8'), 'CREATE TABLE');
  assert.throws(() => classify('SELECT 1; SELECT 2', 'postgresql'));
  assert.throws(() => classify('WITH x AS (DELETE FROM users RETURNING id) SELECT * FROM x', 'postgresql'));
  assert.throws(() => classify('CREATE VIEW v AS SELECT 1', 'mysql'));
});

test('persisted connection passwords stay on the server and confirmations are scoped and single use', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'aidb-test-'));
  const dataPath = join(directory, 'connections.json');
  let executed = 0;
  const password = 'test-placeholder';
  const app = makeApp({ dataPath, administrator: password, adapter: {
    async execute() { executed++; return { columns: [], rows: [], affected: 2, truncated: false }; },
  } });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  assert.equal((await app.inject('/api/connections')).statusCode, 401);
  const signin = await app.inject({ method: 'POST', url: '/api/login', payload: { password } });
  const headers = { cookie: String(signin.headers['set-cookie']).split(';')[0] };
  const input = { name: 'Local', engine: 'mysql', host: 'test.invalid', port: 3306, database: 'work', user: 'tester', password, tls: false, aiEnabled: true };
  const create = await app.inject({ method: 'POST', url: '/api/connections', headers, payload: input });
  assert.equal(create.statusCode, 201);
  assert.equal(create.json().hasPassword, true);
  assert.equal(create.body.includes(password), false);
  assert.equal(JSON.parse(await readFile(dataPath, 'utf8'))[0].secret, password);
  if (process.platform !== 'win32') assert.equal((await stat(dataPath)).mode & 0o777, 0o600);

  const url = `/api/connections/${create.json().id}/execute`;
  const run = (payload: object) => app.inject({ method: 'POST', url, headers, payload: { revision: create.json().revision, ...payload } });
  const sql = 'UPDATE users SET enabled = 0';
  const pending = await run({ schema: 'work', sql });
  assert.equal(pending.json().status, 'confirm');
  assert.equal(executed, 0);
  const { confirmation } = pending.json();
  assert.equal((await run({ schema: 'other', sql, confirmation })).statusCode, 409);
  assert.equal((await run({ schema: 'work', sql: sql + ' WHERE id = 3', confirmation })).statusCode, 409);
  const done = await run({ schema: 'work', sql, confirmation });
  assert.equal(done.json().affected, 2);
  assert.equal((await run({ schema: 'work', sql, confirmation })).statusCode, 409);
  assert.equal(executed, 1);

  const oldToken = (await run({ schema: 'work', sql })).json().confirmation;
  const update = await app.inject({ method: 'PUT', url: `/api/connections/${create.json().id}`, headers: { ...headers, 'x-connection-version': create.json().revision },
    payload: { ...input, host: 'changed.invalid' } });
  assert.equal(update.statusCode, 200);
  const revision = update.json().revision;
  assert.notEqual(revision, create.json().revision);
  assert.equal((await run({ schema: 'work', sql })).statusCode, 409);
  assert.equal((await run({ schema: 'work', sql: 'SELECT 1' })).statusCode, 409);
  assert.equal((await run({ schema: 'work', sql, confirmation: oldToken })).statusCode, 409);
  assert.equal((await run({ schema: 'work', sql, revision, confirmation: oldToken })).statusCode, 409);
  assert.equal((await run({ schema: 'work', sql, revision })).json().status, 'confirm');
  assert.equal((await run({ schema: 'work', sql, revision: undefined })).statusCode, 400);
  const token = (await run({ schema: 'work', sql, revision })).json().confirmation;
  const [original] = JSON.parse(await readFile(dataPath, 'utf8'));
  const copy = { ...original, id: randomUUID() };
  await writeFile(dataPath, JSON.stringify([original, copy]));
  const rows = (await app.inject({ url: '/api/connections', headers })).json();
  const replay = await app.inject({ method: 'POST', url: `/api/connections/${copy.id}/execute`, headers,
    payload: { revision: rows[1].revision, schema: 'work', sql, confirmation: token } });
  assert.equal(replay.statusCode, 409);
  await writeFile(dataPath, JSON.stringify([{ ...original, host: 'another.invalid' }]));
  assert.equal((await run({ schema: 'work', sql, revision, confirmation: token })).statusCode, 409);
  assert.equal(executed, 1);
});

test('agent reads selected schema, keeps data and credentials out of tool replies, and revises SQL', async () => {
  const snapshot: ActiveConnection = { id: 'id', revision: '1', name: 'Example', engine: 'postgresql', host: 'private.invalid', port: 5432,
    user: 'tester', password: 'database-placeholder', database: 'db', tls: false, aiEnabled: true };
  let requestNo = 0;
  const send: typeof fetch = async (_url, init) => {
    requestNo++;
    const body = JSON.parse(String(init?.body));
    const reply = (message: object) => Response.json({ choices: [{ message }] });
    assert.equal(body.model, 'deepseek-flash');
    assert.doesNotMatch(String(init?.body), /database-placeholder|private\.invalid|private-default/);
    if (requestNo === 1) return reply({ content: null, tool_calls: [{ id: 'lookup', type: 'function', function: { name: 'describe_object', arguments: '{"name":"items"}' } }] });
    if (requestNo === 2) {
      assert.match(body.messages.find((message: { role: string }) => message.role === 'tool').content, /sku/);
      return reply({ content: JSON.stringify({ message: '查询商品', sql: 'SELECT sku FROM items' }) });
    }
    assert.match(String(init?.body), /SELECT sku FROM items/);
    return reply({ content: JSON.stringify({ message: '只取 10 条', sql: 'SELECT sku FROM items LIMIT 10' }) });
  };
  const agent = new Agent('test-placeholder', send, {
    async objects() { return []; },
    async describe(_connection, object) {
      assert.deepEqual(object, { schema: 'catalog', name: 'items' });
      return { ...object, kind: 'table', columns: [{ name: 'sku', type: 'text', nullable: false, defaultValue: 'private-default' }],
        constraints: [], indexes: [], ddl: 'DDL', reconstructed: false };
    },
  });
  const draft = await agent.chat('owner', snapshot, { schema: 'catalog', prompt: '查询商品', draft: '' });
  const revised = await agent.chat('owner', snapshot, { schema: 'catalog', prompt: '只取 10 条', draft: draft.sql!, conversationId: draft.conversationId });
  assert.equal(revised.sql, 'SELECT sku FROM items LIMIT 10');
});

test('encoded routes require authorization in server and desktop modes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'aidb-auth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const auth of [{ administrator: randomUUID() }, { desktopToken: randomUUID() }]) {
    const app = makeApp({ dataPath: join(directory, 'connections.json'), ...auth });
    t.after(() => app.close());
    for (const prefix of ['/api', '/%61pi', '/a%70i']) {
      assert.equal((await app.inject(prefix + '/connections')).statusCode, 401);
      assert.equal((await app.inject(prefix + '/session')).statusCode, 401);
      for (const route of ['/connections', '/connections/' + randomUUID() + '/execute']) {
        const response = await app.inject({ method: 'POST', url: prefix + route, payload: {} });
        assert.equal(response.statusCode, 401);
      }
    }
  }
});

test('startup protects existing configuration and lists only public fields', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'aidb-config-'));
  const dataPath = join(directory, 'connections.json');
  const entry = { id: randomUUID(), revision: randomUUID(), name: 'test', engine: 'mysql', host: 'test.invalid',
    port: 3306, database: 'work', user: 'tester', tls: false, aiEnabled: false, password: randomUUID(), extra: randomUUID() };
  await writeFile(dataPath, JSON.stringify([entry]));
  await chmod(dataPath, 0o644);
  const desktopToken = randomUUID();
  const app = makeApp({ dataPath, desktopToken });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  await app.ready();
  if (process.platform !== 'win32') assert.equal((await stat(dataPath)).mode & 0o777, 0o600);
  const list = () => app.inject({ url: '/api/connections', headers: { cookie: 'aidb_session=' + desktopToken } });
  if (process.geteuid) {
    const uid = process.geteuid();
    const otherOwner = t.mock.method(process as { geteuid: () => number }, 'geteuid', () => uid + 1);
    try {
      assert.equal((await list()).statusCode, 500);
    } finally {
      otherOwner.mock.restore();
    }
  }
  const { password, extra, ...visible } = entry;
  const [summary] = (await list()).json();
  assert.match(summary.revision, /^[a-f0-9]{64}$/);
  assert.match(summary.targetId, /^[a-f0-9]{64}$/);
  assert.deepEqual(summary, { ...visible, targetId: summary.targetId, revision: summary.revision, hasPassword: true });
  await writeFile(dataPath, JSON.stringify([{ ...entry, host: 'changed.invalid' }]));
  assert.notEqual((await list()).json()[0].revision, summary.revision);
  assert.notEqual((await list()).json()[0].targetId, summary.targetId);
  await writeFile(dataPath, JSON.stringify([{ ...entry, port: -1 }]));
  const response = await list();
  assert.equal(response.statusCode, 500);
  assert.ok(!response.body.includes(password) && !response.body.includes(extra));
});

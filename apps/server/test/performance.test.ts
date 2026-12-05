import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { ref } from 'vue';
import { useTabs } from '../../web/src/workspace/tabs.js';
import { Agent } from '../src/agent/agent.js';
import { result, ResultBuffer } from '../src/db/drivers/session.js';
import { cancelVerifiedQuery, verifiedTarget } from '../src/db/drivers/mysql.js';
import { makeApp } from '../src/app.js';
import { Pool, limits, type Resource } from '../src/db/pool/pool.js';
import { Catalog } from '../src/db/metadata/catalog.js';
import * as metadata from '../src/db/metadata/queries.js';
import { context, quoteName } from '../../web/src/editor/completion/context.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

const sample = { name: 'sample', engine: 'postgresql' as const, host: 'example.invalid', port: 5432, database: 'work',
  user: 'demo', password: '', aiEnabled: true, tls: false, id: randomUUID(), revision: randomUUID() };

test('all database operations reject an obsolete revision, including first chat and config edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aidb-version-'));
  const desktopToken = randomUUID();
  const app = makeApp({ dataPath: join(dir,'connections.json'), desktopToken });
  t.after(async () => { await app.close(); await rm(dir,{recursive:true,force:true}); });
  const cookie = 'aidb_session=' + desktopToken;
  const created = await app.inject({ method:'POST',url:'/api/connections',headers:{cookie},payload:sample });
  const url = '/api/connections/' + created.json().id;
  const headers = {cookie, 'x-connection-version':created.json().revision};
  assert.equal((await app.inject({method:'PUT',url,headers,payload:{...sample,host:'other.invalid'}})).statusCode,200);
  for (const query of ['/schemas','/objects?schema=work','/structure?schema=work&name=t']) {
    assert.equal((await app.inject({url:url+query,headers})).statusCode,409);
  }
  for (const action of ['/test','/chat','/refresh']) {
    assert.equal((await app.inject({method:'POST',url:url+action,headers,payload:{schema:'work',prompt:'test'}})).statusCode,409);
  }
  assert.equal((await app.inject({method:'DELETE',url,headers})).statusCode,409);
  assert.equal((await app.inject({method:'PUT',url,headers,payload:sample})).statusCode,409);
});

test('bounded checkout, timeout, cancellation, retirement and idle reclamation', async t => {
  const pool = new Pool<Resource>(limits.parse({total:2,perConnection:1,idleMs:20,waitMs:35}));
  t.after(()=>pool.close());
  let closed=0;
  const create = async () => ({async close(){closed++;},async reset(){}});
  const gate = deferred();
  const first = pool.use('a',create,()=>gate.promise);
  await pool.use('b',create,async()=>1);
  await pool.use('c',create,async()=>2);
  assert.equal(pool.size,2);
  assert.equal(closed,1);
  await assert.rejects(pool.use('a',create,async()=>0),/等待超时/);
  const controller = new AbortController();
  const queued = pool.use('a',create,async()=>1,controller.signal);
  controller.abort();
  await assert.rejects(queued, /abort/i);
  pool.retire('a');
  await assert.rejects(pool.use('a',create,async()=>0),/失效/);
  gate.resolve();
  await first;
  await wait(70);
  assert.equal(pool.size,0);
  assert.equal(closed,3);
});

test('metadata shares loads, detaches one reader and prevents stale or oversized cache fills', async () => {
  let reads=0;
  const gate = deferred();
  const source = {...metadata, async schemas() { reads++; await gate.promise; return ['bench']; }};
  const catalog = new Catalog(2048,source);
  const controller = new AbortController();
  const one = catalog.schemas({...sample,signal:controller.signal});
  const rest = Promise.all(Array.from({length:99},()=>catalog.schemas(sample)));
  controller.abort();
  await assert.rejects(one);
  gate.resolve();
  assert.equal((await rest).length,99);
  await catalog.schemas(sample);
  assert.equal(reads,1);
  catalog.invalidate(sample.revision);
  const obsolete=catalog.schemas(sample);
  catalog.invalidate(sample.revision);
  await assert.rejects(obsolete);
  assert.equal(catalog.bytes,0);
  await catalog.schemas({...sample,revision:randomUUID()});
  assert.equal(reads,3);
  const tiny=new Catalog(1,source);
  await tiny.schemas(sample);
  assert.equal(tiny.bytes,0);
});

test('completion resolves identifiers around the cursor and excludes string and comment content', () => {
  const at = (sql: string, engine: typeof sample.engine | 'mysql' | 'dm8' | 'tidb' = 'postgresql') =>
    context(sql.replace('|',''),sql.indexOf('|'),engine,'bench');
  const join = at('SELECT u.| FROM bench.t_user AS u JOIN t_order o ON u.id=o.user_id');
  assert.equal(join?.qualifier,'u');
  assert.deepEqual(join?.sources.map(s=>s.name),['t_user','t_order']);
  assert.equal(at('select * from bench.t_|')?.table,true);
  assert.equal(at('select * from bench.t_|')?.prefix,'t_');
  assert.equal(at('UPDATE t_user SET |')?.sources[0].name,'t_user');
  assert.equal(at('INSERT INTO t_user (|)')?.sources[0].name,'t_user');
  assert.equal(at('select * from old; select u.| from t_user u','dm8')?.sources[0].name,'T_USER');
  assert.equal(at('select "X".| from "MixedCase" "X"')?.sources[0].alias,'X');
  assert.equal(at('select * from x # abc|','tidb'),undefined);
  assert.equal(at("select 'abc|'"),undefined);
  assert.equal(at('select $$abc|$$'),undefined);
  assert.equal(at('select /* xx| */'),undefined);
  assert.equal(at('select x -- ignore|'),undefined);
  assert.equal(quoteName('order','mysql'),String.fromCharCode(96)+'order'+String.fromCharCode(96));
  assert.equal(quoteName('MyTable','postgresql'),'"MyTable"');
});

test('late handshake stays counted until destruction and never becomes idle', async t => {
  const pool = new Pool<Resource>(limits.parse({total:1,waitMs:20}));
  t.after(()=>pool.close());
  const gate = deferred();
  let closed = false;
  await assert.rejects(pool.use('a',async () => {
    await gate.promise;
    return { async close() { closed = true; } };
  },async()=>1),/建立连接超时/);
  assert.equal(pool.size,1);
  gate.resolve();
  await wait(5);
  assert.ok(closed);
  assert.equal(pool.size,0);
});

test('a delayed cancellation never lends its session to another request', async t => {
  const pool = new Pool<Resource>(limits.parse({total:1, waitMs:1000}));
  t.after(()=>pool.close());
  const running = deferred();
  const cancelled = deferred();
  const started = deferred();
  let closed = false;
  const controller = new AbortController();
  const first = pool.use('test', async () => ({
    async cancel() { await cancelled.promise; },
    async close() { closed = true; },
    async reset() { assert.fail('cancelled session reused'); },
  }), async () => { started.resolve(); await running.promise; }, controller.signal);
  await started.promise;
  controller.abort();
  running.resolve();
  const next = pool.use('test',async () => ({ async close() {} }), async () => closed);
  cancelled.resolve();
  await assert.rejects(first,/abort/i);
  assert.equal(await next,true);
  assert.equal(pool.created,2);
});

test('a failed or malformed workspace read cannot be overwritten by automatic persistence', () => {
  for (const source of [null, '{', '{"tabs":[{}]}']) {
    let saved = '';
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { desktopWorkspace: {
      read: () => source, save: (value: string) => { saved = value; return true; },
    } } });
    try {
      const workspace = useTabs(ref([]));
      workspace.initialize();
      workspace.persist();
      assert.equal(saved, '');
      workspace.clearRecovery();
      assert.deepEqual(JSON.parse(saved), { disabled: true });
    } finally {
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  }
});

test('bounded SQL results report clipped cells, large rows and RETURNING counts', () => {
  assert.equal(result(['v'], [['x'.repeat(8193)]], null, 'select').truncated, true);
  assert.equal(result(['v'], [[Buffer.alloc(65)]], 1, 'mutation').truncated, true);
  assert.equal(result(['v'], [['x'.repeat(8193)]], null, 'metadata').truncated, false);
  const output = new ResultBuffer(['v']);
  for (let i = 0; i < 1000; i++) output.push([i]);
  const data = output.finish(1000);
  assert.equal(data.affected, 1000);
  assert.equal(data.rows.length, 500);
  assert.equal(data.truncated, true);
  const wide = new ResultBuffer(['wide']);
  for (let i = 0; i < 500; i++) if (!wide.push(Array(16).fill('x'.repeat(8192)))) break;
  assert.ok(Buffer.byteLength(JSON.stringify(wide.finish())) < 16 * 1024 ** 2);
  assert.equal(wide.finish().truncated, true);
});

test('unverified or mismatched process lists cannot enable targeted cancellation', () => {
  assert.equal(verifiedTarget('mysql', ''), false);
  assert.equal(verifiedTarget('mysql', '8.0.11-TiDB-v8.5.4'), false);
  assert.equal(verifiedTarget('tidb', '8.4.0'), false);
  assert.equal(verifiedTarget('mysql', '8.4.0'), true);
  assert.equal(verifiedTarget('tidb', '8.0.11-TiDB-v8.5.4'), true);
});

test('oversize model inputs stop locally and wide structures only disclose relevant fields', async () => {
  let calls = 0;
  const agent = new Agent(randomUUID(), async (_, init) => {
    const body = String(init?.body);
    assert.ok(Buffer.byteLength(body) <= 15360);
    assert.equal(JSON.parse(body).max_tokens,4096);
    const message = ++calls === 1 ? { content: null, tool_calls: [
      { id: 'wide', type: 'function', function: { name: 'describe_object', arguments: '{"name":"wide"}' } },
    ] } : { content: JSON.stringify({ message: 'ok', sql: 'SELECT c1000 FROM wide' }) };
    if (calls === 2) {
      assert.match(body,/incomplete/);
      assert.doesNotMatch(body,/private-default|private-ddl|c999/);
      assert.match(JSON.parse(body).messages.at(-1).content,/c1000/);
    }
    return Response.json({ choices: [{message}] });
  }, {
    async objects() { return []; },
    async describe(_, object) {
      return { ...object, kind: 'table', reconstructed: false, ddl: 'private-ddl', constraints: [], indexes: [],
        columns: Array.from({length:1000}, (_, i) => ({name:'c'+(i+1), type:'text', nullable:true, defaultValue:'private-default'})) };
    },
  });
  await assert.rejects(agent.chat('owner',sample,{schema:'bench', prompt:'大'.repeat(8000), draft:''}),/预算/);
  assert.equal(calls,0);
  await agent.chat('owner',sample,{schema:'bench',prompt:'查 c1000',draft:''});
  assert.equal(calls,2);
});

test('a missing, denied or late process match never sends a cancellation command', async () => {
  for (const state of ['other-node','denied','late','verified']) {
    const commands: string[] = [];
    let active = true;
    const token = randomUUID();
    const request = cancelVerifiedQuery({ async query(sql, params) {
      commands.push(sql);
      if (commands.length === 1) {
        assert.deepEqual(params,[72,token.length,token]);
        assert.match(sql,/LEFT\(INFO/);
        if (state === 'denied') throw new Error('access denied');
        if (state === 'late') active = false;
      }
      return result([],state === 'other-node' ? [] : [['8.4.0','owner']]);
    } }, 'mysql', 72, token, () => active);
    if (state === 'denied') await assert.rejects(request,/denied/);
    else await request;
    assert.deepEqual(commands.slice(1), state === 'verified' ? ['KILL QUERY 72'] : []);
  }
});

test('unserializable and deeply nested results do not escape row events or lose affected counts', () => {
  let value: unknown = 1;
  for (let i=0;i<20000;i++) value = [value];
  for (const item of [value, { toJSON() { throw Error('cannot serialize'); } }]) {
    const output = new ResultBuffer(['json']);
    output.push([item]);
    const data = output.finish(20000);
    assert.equal(data.affected,20000);
    assert.equal(data.truncated,true);
    assert.doesNotThrow(() => JSON.stringify(data));
  }
});

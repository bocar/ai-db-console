import assert from 'node:assert/strict';
import pg from 'pg';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool, limits } from '../apps/server/src/db/pool/pool.ts';
import { Catalog } from '../apps/server/src/db/metadata/catalog.ts';
import { database } from '../apps/server/src/db/index.ts';

// Count driver calls in this isolated process without logging statements or parameter values.
const originalQuery = pg.Client.prototype.query;
let catalogQueries = 0;
pg.Client.prototype.query = function (...args) {
  const sql = args[0]?.text ?? args[0];
  if (typeof sql === 'string' && /information_schema|pg_catalog|pg_class|pg_attribute|pg_constraint|pg_indexes/i.test(sql)) catalogQueries++;
  return originalQuery.apply(this, args);
};
const pool = new Pool(limits.parse({ total: 20, idleMs: 5000 }));
const catalog = new Catalog(128 * 1024 ** 2);
const config = { engine: 'postgresql', host: '127.0.0.1', port: Number(process.env.PGPORT ?? 44110),
  database: 'postgres', user: 'postgres', password: process.env.PGPASSWORD, pool, id: 'bench', revision: 'bench' };
const ref = { schema: 'bench', name: 't_user' };
const duration = Number(process.env.SOAK_SECONDS ?? 1800);
function stats(samples) {
  const sorted = [...samples].sort((a,b) => a-b);
  return Object.fromEntries([50,95,99].map(p => ['p'+p, +sorted[Math.ceil(sorted.length*p/100)-1].toFixed(4)]));
}
async function measure(load) {
  const samples = [];
  for (let i=0;i<220;i++) {
    const start = performance.now();
    await load();
    if (i>=20) samples.push(performance.now()-start);
  }
  return stats(samples);
}
function memory() {
  global.gc?.();
  const { rss, heapUsed } = process.memoryUsage();
  return { rss, heapUsed, cache: catalog.bytes, connections: pool.size, opened: pool.created };
}
try {
  const combined = await Promise.all(Array.from({length:100}, () => catalog.describe(config,ref)));
  assert.equal(catalog.loads,1);
  console.log({ catalogQueriesFor100: catalogQueries });
  assert.equal(combined[0].columns.length,4);
  const wide = await catalog.describe(config,{schema:'bench',name:'wide'},true);
  assert.equal(wide.columns.length,1000);
  assert.ok(wide.ddl.includes('"c1000"'));
  const names = new Set();
  for (let i=0;i<10000;i+=200) {
    const page = await catalog.objects(config,'bench','item_',i);
    for (const item of page) names.add(item.name);
  }
  assert.equal(names.size,10000);
  assert.equal((await catalog.objects(config,'bench','item_10000')).length,1);
  console.log({ combined:combined.length,loadsForCombined:1,wide:wide.columns.length,tables:names.size,
    structure:await measure(()=>catalog.describe(config,ref,true)),list:await measure(()=>catalog.objects(config,'bench','item_')) });
  console.log({ catalogQueriesBeforeSoak: catalogQueries });
  const start = Date.now();
  const samples = [];
  let last = -1, peak = 0, errors = 0, peakRss = 0;
  while(Date.now()-start<duration*1000) {
    const t = performance.now();
    try {
      await Promise.all([catalog.describe(config,ref),catalog.objects(config,'bench','item_',samples.length%50*200),
        ...Array.from({length:3},()=>database.execute(config,'bench','SELECT 1','SELECT'))]);
    } catch(e) { errors++; if (errors===1) console.error(e.code ?? e.name); }
    samples.push(performance.now()-t);
    const minute = Math.floor((Date.now()-start)/60000);
    peak = Math.max(peak,pool.size);
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
    if (last!==minute) { console.log({minute,errors,...memory()}); last=minute; }
    await wait(250);
  }
  console.log({seconds:(Date.now()-start)/1000, batches:samples.length,peak,peakRss,catalogQueries,errors,...stats(samples),...memory()});
  await wait(10500);
  console.log({afterIdle:memory()});
  assert.equal(pool.size,0);
  assert.equal(errors,0);
} finally { pg.Client.prototype.query = originalQuery; await pool.close(); }

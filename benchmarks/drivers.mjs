// Disposable local containers only. Use unique table names to avoid touching existing data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool, limits } from '../apps/server/src/db/pool/pool.ts';
import { Catalog } from '../apps/server/src/db/metadata/catalog.ts';
import { database } from '../apps/server/src/db/index.ts';
import { SqlExecution } from '../apps/server/src/execution/sql.ts';

const targets = [
  ['postgresql',44110,'postgres','postgres','bench',process.env.PGPASSWORD],
  ['mysql',44111,'root','bench','bench',process.env.MYSQL_TEST_PASSWORD],
  ['tidb',44112,'root','test','test',''],
  ['dm8',44113,'SYSDBA','SYSDBA','SYSDBA',process.env.DM_TEST_PASSWORD],
];

for (const [engine,port,user,databaseName,schema,password] of targets) {
  if (process.env.ENGINE && process.env.ENGINE !== engine) continue;
  const pool = new Pool(limits.parse({}));
  const config = { engine, port, user, database:databaseName, password, host:'127.0.0.1', id:engine, revision:engine, pool };
  const catalog = new Catalog(1024 ** 2);
  const execution = new SqlExecution();
  const table = 'smoke_' + randomUUID().slice(0,8);
  const name = engine==='dm8' ? table.toUpperCase() : table;
  const execute = sql => execution.execute('owner',config,database,schema,sql);
  async function write(sql) {
    const check = await execute(sql);
    assert.equal(check.status,'confirm');
    const result = await execution.execute('owner',config,database,schema,sql,check.confirmation);
    assert.equal(result.status,'ok');
    return result;
  }
  let step = 'connect';
  try {
    assert.ok((await catalog.schemas(config)).includes(schema));
    step = 'create';
    await write('CREATE TABLE '+name+' (id INT PRIMARY KEY, label VARCHAR(30))');
    step = 'objects';
    assert.equal((await catalog.objects(config,schema,name))[0]?.name,name);
    step = 'fields';
    const basic = await catalog.describe(config,{schema,name});
    assert.equal(basic.columns.length,2);
    assert.equal(basic.ddl,'');
    assert.ok((await catalog.findByColumn(config,schema,'label')).length);
    step = 'DDL';
    assert.ok((await catalog.describe(config,{schema,name},true)).ddl.toLowerCase().includes(table));
    step = 'DML';
    for(const sql of ["INSERT INTO "+name+" (id,label) VALUES (1,'test')","UPDATE "+name+" SET label='ok' WHERE id=1"]) {
      assert.equal(Number((await write(sql)).affected),1);
    }
    assert.equal((await execute('SELECT label FROM '+name)).rows[0][0],'ok');
    assert.equal(Number((await write('DELETE FROM '+name+' WHERE id=1')).affected),1);
    assert.equal((await execute('SELECT id FROM '+name)).rows.length,0);
    if (engine === 'postgresql') {
      step = 'stream RETURNING';
      const returned = await write("INSERT INTO " + name + " (id) SELECT generate_series(1,20000) RETURNING id, repeat('x', 2048)");
      assert.equal(returned.affected, 20000);
      const nested = await write("UPDATE " + name + " SET label='nested' WHERE id=1 RETURNING (repeat('[',5000) || '1' || repeat(']',5000))::json");
      assert.equal(nested.affected,1);
      assert.equal(nested.truncated,true);
      assert.equal(returned.rows.length, 500);
      assert.equal(returned.truncated, true);
      assert.equal(Number((await execute('SELECT COUNT(*) FROM '+name)).rows[0][0]), 20000);
    }
    console.log(engine,'PASS', {opened:pool.created,idle:pool.size});
    if(engine !== 'dm8') {
      step='cancel';
      const clock=Date.now();
      const controller=new AbortController();
      const query=database.execute({...config,signal:controller.signal},schema,engine==='postgresql'?'SELECT pg_sleep(5)':'SELECT SLEEP(5)','SELECT');
      setTimeout(()=>controller.abort(),200);
      const outcome=await query.then(()=> 'returned',e=>e.code ?? e.name);
      const elapsed=Date.now()-clock;
      console.log(engine,'cancel',outcome,elapsed);
      assert.ok(elapsed<3500);
      assert.equal(Number((await execute('SELECT 1')).rows[0][0]),1);
    }
  } catch(e) {
    console.error(engine,step,e.code ?? e.name,String(e.message).split('\n').slice(-1)[0].slice(0,140));
    process.exitCode=1;
  } finally { await pool.close(); }
}

import type { DbColumn, DbConstraint, DbObject, DbStructure, ObjectRef } from '../../../../../packages/contracts/index.js';
import { RequestError, type ActiveConnection } from '../../connections/store.js';
import { mysqlLike } from '../dialect/sql.js';
import { withSession } from '../index.js';

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[][] }>;
const systemSchemas = ['information_schema', 'pg_catalog', 'pg_toast', 'sys', 'system', 'mysql', 'performance_schema'];

function quote(value: string, marker = '"'): string {
  return marker + value.replaceAll(marker, marker + marker) + marker;
}

function searchPattern(term: string): string {
  const escaped = term.toLowerCase().replace(/[!%_]/g, '!$&');
  return `%${escaped}%`;
}

export async function schemas(config: ActiveConnection): Promise<string[]> {
  if (mysqlLike(config.engine)) return [config.database];
  const sql = config.engine === 'postgresql'
    ? 'SELECT schema_name FROM information_schema.schemata ORDER BY schema_name'
    : `SELECT OWNER FROM ALL_OBJECTS
       UNION SELECT NAME FROM SYS.SYSOBJECTS WHERE TYPE$ = 'SCH' AND PID IN (SELECT USER_ID FROM USER_USERS)
       UNION SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL
       ORDER BY 1`;
  return withSession(config, async (session) => (await session.query(sql)).rows.map(([name]) => String(name))
    .filter((name) => !systemSchemas.includes(name.toLowerCase()) && !name.startsWith('pg_temp_')));
}

async function lookup(query: Query, config: ActiveConnection, schema: string, term: string, exact: boolean, offset: number): Promise<DbObject[]> {
  if (mysqlLike(config.engine) && config.database !== schema) throw new RequestError(400, '请选择当前连接配置的数据库');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RequestError(400, '分页参数无效');
  const dm = config.engine === 'dm8';
  const pg = config.engine === 'postgresql';
  const name = dm ? 'OBJECT_NAME' : 'table_name';
  const placeholder = pg ? '$2' : '?';
  const filter = exact ? `${name} = ${placeholder}` : `LOWER(${name}) LIKE ${placeholder} ESCAPE '!'`;
  const sql = dm
    ? `SELECT OBJECT_NAME, OBJECT_TYPE FROM ALL_OBJECTS WHERE OWNER = ? AND OBJECT_TYPE IN ('TABLE', 'VIEW') AND ${filter} ORDER BY OBJECT_NAME OFFSET ${offset} ROWS FETCH NEXT 200 ROWS ONLY`
    : `SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = ${pg ? '$1' : '?'} AND table_type IN ('BASE TABLE', 'VIEW') AND ${filter} ORDER BY table_name LIMIT 200 OFFSET ${offset}`;
  const pattern = exact ? term : searchPattern(term);
  return (await query(sql, [schema, pattern])).rows.map(([name, type]) => ({
    schema, name: String(name), kind: type === 'VIEW' ? 'view' : 'table',
  }));
}

export function objects(config: ActiveConnection, schema: string, term = '', offset = 0): Promise<DbObject[]> {
  return withSession(config, session => lookup(session.query, config, schema, term, false, offset));
}

export async function findByColumn(config: ActiveConnection, schema: string, term: string): Promise<string[]> {
  if (mysqlLike(config.engine) && schema !== config.database) throw new RequestError(400, '数据库范围错误');
  const dm = config.engine === 'dm8';
  const pg = config.engine === 'postgresql';
  const sql = `SELECT DISTINCT TABLE_NAME FROM ${dm ? 'ALL_TAB_COLUMNS' : 'information_schema.columns'}
    WHERE ${dm ? 'OWNER' : 'TABLE_SCHEMA'} = ${pg ? '$1' : '?'} AND LOWER(COLUMN_NAME) LIKE ${pg ? '$2' : '?'} ESCAPE '!'
    ORDER BY TABLE_NAME ${dm ? 'FETCH FIRST 20 ROWS ONLY' : 'LIMIT 20'}`;
  const pattern = searchPattern(term);
  return withSession(config, async session => (await session.query(sql, [schema, pattern])).rows.map(([name]) => String(name)));
}

function columns(rows: unknown[][]): DbColumn[] {
  return rows.map(([name, type, nullable, value, , , comment]) => ({
    name: String(name), type: String(type), nullable: nullable === true || nullable === 'YES' || nullable === 'Y',
    ...(comment ? { comment: String(comment) } : {}),
    ...(value == null ? {} : { defaultValue: String(value).trimEnd() }),
  }));
}

function indexRows(rows: unknown[][]): DbStructure['indexes'] {
  const groups = new Map<string, string[]>();
  for (const [name, definition] of rows) {
    const values = groups.get(String(name)) ?? [];
    values.push(String(definition ?? ''));
    groups.set(String(name), values);
  }
  return [...groups].map(([name, values]) => ({ name, definition: values.join(', ') }));
}

function keyRows(rows: unknown[][]): DbConstraint[] {
  const groups = new Map<string, { kind: string; names: string[]; parents: string[]; target: string }>();
  for (const [name, kind, column, schema, table, parent] of rows) {
    const entry = groups.get(String(name)) ?? { kind: String(kind), names: [], parents: [], target: '' };
    if (column != null) entry.names.push(String(column));
    if (parent != null) entry.parents.push(String(parent));
    if (table != null) entry.target = `${schema}.${table}`;
    groups.set(String(name), entry);
  }
  return [...groups].map(([name, item]) => ({ name, kind: item.kind,
    definition: item.names.join(', ') + (item.target ? ` → ${item.target} (${item.parents.join(', ')})` : ''),
  }));
}

async function mysqlStructure(object: DbObject, query: Query, full: boolean): Promise<DbStructure> {
  const params = [object.schema, object.name];
  const names = `${quote(object.schema, '`')}.${quote(object.name, '`')}`;

  const fields = await query(`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, NULL, NULL, COLUMN_COMMENT
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, params);
  const keys = await query(`SELECT c.CONSTRAINT_NAME, c.CONSTRAINT_TYPE, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME
    FROM information_schema.TABLE_CONSTRAINTS c LEFT JOIN information_schema.KEY_COLUMN_USAGE k
    ON k.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME
    WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ? ORDER BY c.CONSTRAINT_NAME, k.ORDINAL_POSITION`, params);
  if (!full) return basic(object, columns(fields.rows), keyRows(keys.rows));
  const structure = await query(`SHOW CREATE ${object.kind.toUpperCase()} ${names}`);
  const indexes = await query(`SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, params);
  return { ...object, ddl: String(structure.rows[0]?.[1] ?? ''), reconstructed: false,
    columns: columns(fields.rows), constraints: keyRows(keys.rows), indexes: indexRows(indexes.rows) };
}

async function postgresStructure(object: DbObject, query: Query, full: boolean): Promise<DbStructure> {
  const params = [object.schema, object.name];
  const relation = `FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`;
  const match = 'n.nspname = $1 AND c.relname = $2';
  const fields = await query(`SELECT a.attname, pg_catalog.format_type(a.atttypid,a.atttypmod), NOT a.attnotnull,
    pg_catalog.pg_get_expr(d.adbin,d.adrelid), a.attidentity, a.attgenerated, pg_catalog.col_description(c.oid,a.attnum) ${relation}
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE ${match} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, params);
  const keys = await query(`SELECT k.conname, k.contype, pg_catalog.pg_get_constraintdef(k.oid) ${relation}
    JOIN pg_catalog.pg_constraint k ON k.conrelid = c.oid WHERE ${match} ORDER BY k.conname`, params);
  const output = columns(fields.rows);
  const constraints = keys.rows.map(([name, kind, value]) => ({ name: String(name), kind: String(kind), definition: String(value) }));
  if (!full) return basic(object, output, constraints);
  const indexes = await query(`SELECT i.relname, pg_catalog.pg_get_indexdef(i.oid), k.oid IS NULL ${relation}
    JOIN pg_catalog.pg_index j ON j.indrelid = c.oid JOIN pg_catalog.pg_class i ON i.oid = j.indexrelid
    LEFT JOIN pg_catalog.pg_constraint k ON k.conindid = i.oid AND k.contype IN ('p','u','x')
    WHERE ${match} ORDER BY i.relname`, params);
  const name = `${quote(object.schema)}.${quote(object.name)}`;
  let ddl: string;
  if (object.kind === 'view') {
    const view = await query(`SELECT pg_catalog.pg_get_viewdef(c.oid) ${relation} WHERE ${match}`, params);
    ddl = `CREATE VIEW ${name} AS\n${String(view.rows[0]?.[0] ?? '').replace(/;\s*$/, '')};`;
  } else {
    const definitions = output.map((column, i) => {
      const [, , , , identity, generated] = fields.rows[i];
      let expression = '';
      if (identity) {
        const generation = identity === 'a' ? 'ALWAYS' : 'BY DEFAULT';
        expression = ` GENERATED ${generation} AS IDENTITY`;
      } else if (generated) {
        const storage = generated === 'v' ? 'VIRTUAL' : 'STORED';
        expression = ` GENERATED ALWAYS AS (${column.defaultValue}) ${storage}`;
      } else if (column.defaultValue !== undefined) {
        expression = ` DEFAULT ${column.defaultValue}`;
      }
      return `${quote(column.name)} ${column.type}${expression}${column.nullable ? '' : ' NOT NULL'}`;
    });
    definitions.push(...constraints.map((item) => `CONSTRAINT ${quote(item.name)} ${item.definition}`));
    ddl = `CREATE TABLE ${name} (\n  ${definitions.join(',\n  ')}\n);`;
    for (const [, definition, standalone] of indexes.rows) if (standalone) ddl += `\n${definition};`;
  }
  return { ...object, columns: output, constraints, indexes: indexRows(indexes.rows), ddl, reconstructed: true };
}

async function dmStructure(object: DbObject, query: Query, full: boolean): Promise<DbStructure> {
  const params = [object.schema, object.name];
  const fields = await query(`SELECT t.COLUMN_NAME, t.DATA_TYPE, t.NULLABLE, t.DATA_DEFAULT, NULL, NULL, c.COMMENTS FROM ALL_TAB_COLUMNS t
    LEFT JOIN ALL_COL_COMMENTS c ON t.OWNER=c.OWNER AND t.TABLE_NAME=c.TABLE_NAME AND t.COLUMN_NAME=c.COLUMN_NAME
    WHERE t.OWNER = ? AND t.TABLE_NAME = ? ORDER BY t.COLUMN_ID`, params);
  const keys = await query(`SELECT c.CONSTRAINT_NAME, c.CONSTRAINT_TYPE, k.COLUMN_NAME, p.OWNER, p.TABLE_NAME, r.COLUMN_NAME
    FROM ALL_CONSTRAINTS c LEFT JOIN ALL_CONS_COLUMNS k ON k.OWNER = c.OWNER AND k.CONSTRAINT_NAME = c.CONSTRAINT_NAME
    LEFT JOIN ALL_CONSTRAINTS p ON c.R_OWNER = p.OWNER AND c.R_CONSTRAINT_NAME = p.CONSTRAINT_NAME
    LEFT JOIN ALL_CONS_COLUMNS r ON r.OWNER = p.OWNER AND r.CONSTRAINT_NAME = p.CONSTRAINT_NAME AND r.POSITION = k.POSITION
    WHERE c.OWNER = ? AND c.TABLE_NAME = ? ORDER BY c.CONSTRAINT_NAME, k.POSITION`, params);
  if (!full) return basic(object, columns(fields.rows), keyRows(keys.rows));
  const indexes = await query(`SELECT INDEX_NAME, COLUMN_NAME FROM ALL_IND_COLUMNS
    WHERE TABLE_OWNER = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, COLUMN_POSITION`, params);
  const ddl = await query('SELECT DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL', [object.kind.toUpperCase(), object.name, object.schema]);
  return { ...object, columns: columns(fields.rows), constraints: keyRows(keys.rows), indexes: indexRows(indexes.rows),
    ddl: String(ddl.rows[0]?.[0] ?? ''), reconstructed: false };
}

function basic(object: DbObject, columns: DbColumn[], constraints: DbConstraint[]): DbStructure {
  return { ...object, columns, constraints, ddl: '', indexes: [], reconstructed: false };
}

export async function describe(config: ActiveConnection, ref: ObjectRef, full = true): Promise<DbStructure> {
  return withSession(config, async session => {
    const [object] = await lookup(session.query, config, ref.schema, ref.name, true, 0);
    if (!object) throw new RequestError(404, '找不到对象');
    if (mysqlLike(config.engine)) return mysqlStructure(object, session.query, full);
    if (config.engine === 'postgresql') return postgresStructure(object, session.query, full);
    return dmStructure(object, session.query, full);
  });
}

import mysql from 'mysql2';
import { randomUUID } from 'node:crypto';
import type { ActiveConnection } from '../../connections/store.js';
import { ResultBuffer, result, type Session } from './session.js';

export async function mysqlSession(config: ActiveConnection): Promise<Session> {
  const timeout = config.pool?.options.timeoutMs ?? 30_000;
  const connection = mysql.createConnection({
    host: config.host, port: config.port, user: config.user, password: config.password, database: config.database,
    ssl: config.tls ? { rejectUnauthorized: true } : undefined, connectTimeout: config.pool?.options.waitMs ?? 5000,
    allowPublicKeyRetrieval: ['127.0.0.1', '::1'].includes(config.host),
    multipleStatements: false, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, rowsAsArray: true,
  });
  const promised = connection.promise();
  try { await promised.connect(); await promised.query('SET SESSION autocommit = 1'); }
  catch (error) { connection.destroy(); throw error; }
  let destroyed = false;
  let used = false;
  let marker = '';
  let interrupted: (() => void) | undefined;
  connection.on('error', () => { destroyed = true; });
  return {
    async query(sql, values = [], mode = 'metadata') {
      used ||= mode !== 'metadata';
      const queryOnly = mode === 'select';
      if (!queryOnly) {
        const [rows, fields] = await promised.query({ sql, values, timeout });
        return Array.isArray(rows) ? result(fields.map((field) => field.name), rows as unknown[][], null, mode) :
          result([], [], 'affectedRows' in rows ? rows.affectedRows : null);
      }
      // TiDB 8.5 treats READ ONLY as a no-op. Close its query transaction without committing.
      await promised.query(config.engine === 'tidb' ? 'START TRANSACTION' : 'START TRANSACTION READ ONLY');
      return new Promise((resolve, reject) => {
        let output = new ResultBuffer([]);
        marker = '/*' + randomUUID() + '*/';
        interrupted = () => reject(new Error('查询连接已关闭'));
        const query = connection.query({ sql: marker + sql, values, timeout });
        query.on('fields', (fields) => { output = new ResultBuffer((fields as unknown as mysql.FieldPacket[]).map(field => field.name)); });
        query.on('error', reject);
        const stream = query.stream();
        stream.on('error', reject);
        stream.on('data', (row: unknown[]) => {
          if (!output.push(row)) {
            destroyed = true;
            stream.destroy();
            connection.destroy();
            resolve(output.finish());
          }
        });
        stream.on('end', () => { interrupted = undefined; marker = ''; resolve(output.finish()); });
      });
    },
    healthy: () => !destroyed,
    async reset() {
      if (destroyed) throw new Error('会话不可复用');
      if (used) await new Promise<void>((resolve, reject) => connection.reset(error => error ? reject(error) : resolve()));
      if (used) await promised.query({ sql: 'SET SESSION autocommit = 1', timeout });
      used = false;
    },
    async cancel() {
      const id = connection.threadId;
      if (!id || !marker || !Number.isSafeInteger(id) || destroyed) return;
      await config.pool?.control(config.revision, async () => {
        const control = await mysqlSession(config);
        try {
          const token = marker;
          await cancelVerifiedQuery(control, config.engine, id, token, () => !destroyed && marker === token);
        } finally { await control.close(); }
      });
    },
    async close() { destroyed = true; connection.destroy(); interrupted?.(); },
  };
}

// A different node, hidden process list or unsupported version falls back to closing the original socket.
export function verifiedTarget(engine: string, version: string) {
  return engine === 'tidb' ? /-TiDB-v[6789]\./i.test(version) : /^8\.\d+\.\d+(?:$|-)/.test(version) && !/tidb|mariadb/i.test(version);
}

export async function cancelVerifiedQuery(control: Pick<Session, 'query'>, engine: string, id: number, token: string, active: () => boolean) {
  if (!token || !Number.isSafeInteger(id) || !active()) return;
  const check = await control.query(
    "SELECT VERSION(), USER FROM information_schema.PROCESSLIST WHERE ID=? AND USER=SUBSTRING_INDEX(USER(),'@',1) AND LEFT(INFO,?)=?",
    [id, token.length, token]);
  const version = String(check.rows[0]?.[0] ?? '');
  if (!verifiedTarget(engine, version) || !active()) return;
  await control.query(engine === 'tidb' ? `KILL TIDB QUERY ${id}` : `KILL QUERY ${id}`);
}

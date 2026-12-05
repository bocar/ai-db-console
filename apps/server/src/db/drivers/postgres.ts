import pg from 'pg';
import { randomUUID } from 'node:crypto';
import Cursor from 'pg-cursor';
import type { ActiveConnection } from '../../connections/store.js';
import { ResultBuffer, result, type Session } from './session.js';

export async function postgresSession(config: ActiveConnection): Promise<Session> {
  const timeout = config.pool?.options.timeoutMs ?? 30_000;
  const client = new pg.Client({
    host: config.host, port: config.port, user: config.user, password: config.password, database: config.database,
    ssl: config.tls ? { rejectUnauthorized: true } : undefined, connectionTimeoutMillis: config.pool?.options.waitMs ?? 5000, statement_timeout: timeout,
    options: '-c standard_conforming_strings=on',
  });
  let broken = false;
  client.on('error', () => { broken = true; });
  await client.connect();
  let used = false;
  let marker = '';
  return {
    async query(sql, values = [], mode = 'metadata') {
      const queryOnly = mode === 'select';
      used ||= mode !== 'metadata' || sql.startsWith('SET ');
      if (queryOnly) {
        await client.query('BEGIN READ ONLY');
        marker = '/*' + randomUUID() + '*/';
        const cursor = client.query(new Cursor<unknown[]>(marker + sql, values, { rowMode: 'array' }));
        try {
          let output: ResultBuffer | undefined;
          for (;;) {
            const { rows, fields } = await new Promise<{ rows: unknown[][]; fields: pg.FieldDef[] }>((resolve, reject) => {
              cursor.read(16, (error, rows, response) => {
                if (error) reject(error);
                else resolve({ rows, fields: response.fields });
              });
            });
            output ??= new ResultBuffer(fields.map(field => field.name));
            if (!rows.every(row => output!.push(row)) || rows.length < 16) return output.finish();
          }
        } finally { await cursor.close(); }
      }
      const command: pg.QueryArrayConfig & { queryMode: 'extended' } = { text: sql, values, rowMode: 'array', queryMode: 'extended' };
      if (mode === 'mutation') {
        // Drain RETURNING to completion even after the display budget is exhausted.
        return new Promise((resolve, reject) => {
          let buffer: ResultBuffer | undefined;
          const query = new pg.Query<unknown[]>(command);
          query.on('row', (row, data) => {
            buffer ??= new ResultBuffer(data!.fields.map(field => field.name));
            buffer.push(row);
          });
          query.on('error', reject);
          query.on('end', data => resolve((buffer ?? new ResultBuffer(data.fields.map(field => field.name))).finish(data.rowCount)));
          client.query(query);
        });
      }
      const data = await client.query<unknown[]>(command);
      return result(data.fields.map((field) => field.name), data.rows, data.rowCount, mode);
    },
    healthy: () => !broken,
    async reset() {
      if (broken) throw new Error('连接已断开');
      if (used) {
        await client.query('ROLLBACK');
        await client.query('DISCARD ALL');
        used = false;
      }
    },
    async cancel() {
      const pid = (client as pg.Client & { processID?: number }).processID;
      if (!pid || broken || !marker) return;
      await config.pool?.control(config.revision, async () => {
        const control = await postgresSession(config);
        try { if (!broken) await control.query(
          "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid=$1 AND usename=current_user AND state='active' AND left(query, length($2))=$2", [pid, marker]); }
        finally { await control.close(); }
      });
    },
    async close() { await client.end(); },
  };
}

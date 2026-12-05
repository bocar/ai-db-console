import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { RequestError } from '../../connections/store.js';
import type { ActiveConnection } from '../../connections/store.js';
import { maxRows, result, type Session } from './session.js';

const require = createRequire(import.meta.url);

type DmDriver = {
  NUMBER: number; fetchAsString: number[];
  getConnection(options: Record<string, unknown>): Promise<{
    execute(sql: string, binds: unknown[], options: Record<string, unknown>): Promise<{
      metaData?: { name: string }[]; rows?: unknown[][]; rowsAffected?: number;
    }>;
    close(): Promise<void>;
  }>;
};

type Lob = { getData(): Promise<string | Buffer>; getLength(): Promise<number>; close(): Promise<void> };
function isLob(value: unknown): value is Lob {
  return Boolean(value && typeof value === 'object' && 'getData' in value && typeof value.getData === 'function');
}

export async function dmSession(config: ActiveConnection): Promise<Session> {
  const timeout = config.pool?.options.timeoutMs ?? 30_000;
  const directory = resolve(process.env.AI_DB_DATA_DIR ?? 'data', 'drivers');
  let dm: DmDriver;
  try { dm = require(resolve(directory, 'node_modules', 'dmdb')) as DmDriver; }
  catch { throw new RequestError(503, `达梦驱动不可用，请在 ${directory} 安装受许可的 dmdb 驱动`); }
  dm.fetchAsString = [dm.NUMBER];
  const host = config.host.includes(':') ? `[${config.host}]` : config.host;
  const connection = await dm.getConnection({
    connectString: `${host}:${config.port}`, user: config.user, password: config.password,
    schema: config.database || undefined, connectTimeout: config.pool?.options.waitMs ?? 5000, socketTimeout: timeout,
  });
  let used = false;
  return {
    async query(sql, binds = [], mode = 'metadata') {
      const queryOnly = mode === 'select';
      used ||= mode !== 'metadata' || sql.startsWith('SET ');
      if (queryOnly) await connection.execute('SET TRANSACTION READ ONLY', [], { autoCommit: false });
      const data = await connection.execute(sql, binds, { autoCommit: !queryOnly, ...(mode === 'metadata' ? {} : { maxRows: maxRows + 1 }) });
      const rows = data.rows ?? [];
      let clipped = false;
      for (const row of rows) for (let index = 0; index < row.length; index++) {
        const value = row[index];
        if (!isLob(value)) continue;
        try {
          if (mode !== 'metadata' && await value.getLength() > 8192) { clipped = true; row[index] = '[LOB > 8192]'; }
          else row[index] = await value.getData();
        }
        finally { await value.close(); }
      }
      const output = result(data.metaData?.map((field) => field.name) ?? [], rows, data.rowsAffected ?? null, mode);
      output.truncated ||= clipped;
      return output;
    },
    async reset() {
      if (used) throw new Error('达梦执行会话已使用，销毁以隔离状态');
    },
    async close() { await connection.close(); },
  };
}

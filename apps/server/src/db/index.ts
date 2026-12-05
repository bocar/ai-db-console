import type { SqlOperation } from '../../../../packages/contracts/index.js';
import { RequestError, type ActiveConnection } from '../connections/store.js';
import { dmSession } from './drivers/dm.js';
import { mysqlSession } from './drivers/mysql.js';
import { postgresSession } from './drivers/postgres.js';
import type { Result, Session } from './drivers/session.js';

export type { Session } from './drivers/session.js';
export type Database = { execute(connection: ActiveConnection, schema: string, sql: string, operation: SqlOperation): Promise<Result> };

export async function withSession<T>(config: ActiveConnection, run: (session: Session) => Promise<T>): Promise<T> {
  if (config.engine === 'dm8' && config.tls) throw new RequestError(400, '达梦 TLS 需要部署环境提供驱动证书，请联系管理员');
  let connect = mysqlSession;
  if (config.engine === 'postgresql') connect = postgresSession;
  else if (config.engine === 'dm8') connect = dmSession;

  if (config.pool) return config.pool.use(config.revision, () => connect(config), run, config.signal);
  const session = await connect(config);
  try { return await run(session); }
  finally { await session.close().catch(() => undefined); }
}

export const database: Database = {
  execute: (config, schema, sql, operation) => withSession(config, async (session) => {
    const name = `"${schema.replaceAll('"', '""')}"`;
    if (config.engine === 'postgresql') await session.query(`SET search_path TO ${name}`);
    else if (config.engine === 'dm8') await session.query(`SET SCHEMA ${name}`);
    else if (schema !== config.database) throw new RequestError(400, '请选择当前连接配置的数据库');
    return session.query(sql, [], operation === 'SELECT' ? 'select' : 'mutation');
  }),
};

export async function testConnection(config: ActiveConnection): Promise<Result> {
  return withSession(config, (session) => session.query(config.engine === 'dm8' ? 'SELECT 1 FROM DUAL' : 'SELECT 1'));
}

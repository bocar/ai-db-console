import { randomUUID } from 'node:crypto';
import type { SqlOutcome } from '../../../../packages/contracts/index.js';
import { RequestError } from '../connections/store.js';
import type { ActiveConnection } from '../connections/store.js';
import type { Database } from '../db/index.js';
import { classify } from '../db/dialect/sql.js';

export class SqlExecution {
  private confirmations = new Map<string, { owner: string; connectionId: string; revision: string; schema: string; sql: string; expiry: number }>();

  async execute(owner: string, connection: ActiveConnection, database: Database, schema: string, sql: string, token?: string): Promise<SqlOutcome> {
    const operation = classify(sql, connection.engine);
    if (operation !== 'SELECT') {
      if (!token) {
        const now = Date.now();
        for (const [key, confirmation] of this.confirmations) if (confirmation.expiry < now) this.confirmations.delete(key);
        if (this.confirmations.size >= 512) throw new RequestError(429, '确认请求过多，请稍后重试');
        const confirmation = randomUUID();
        this.confirmations.set(confirmation, { owner, connectionId: connection.id, revision: connection.revision, schema, sql, expiry: now + 120_000 });
        return { status: 'confirm', operation, confirmation };
      }
      const confirmation = this.confirmations.get(token);
      if (!confirmation || confirmation.expiry < Date.now() || confirmation.owner !== owner ||
          confirmation.connectionId !== connection.id || confirmation.revision !== connection.revision || confirmation.schema !== schema || confirmation.sql !== sql) {
        throw new RequestError(409, '连接或 SQL 已变更，或确认已过期，请重新确认');
      }
      this.confirmations.delete(token);
    }
    return { status: 'ok', operation, ...await database.execute(connection, schema, sql, operation) };
  }
}

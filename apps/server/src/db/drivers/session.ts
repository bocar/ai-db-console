import type { SqlResult } from '../../../../../packages/contracts/index.js';
import type { Resource } from '../pool/pool.js';

export const maxRows = 500;
const maxBytes = 16 * 1024 * 1024;

export type Result = SqlResult;
type QueryMode = 'metadata' | 'select' | 'mutation';
export type Session = Resource & { query(sql: string, params?: unknown[], mode?: QueryMode): Promise<Result>; close(): Promise<void> };
export class ResultBuffer {
  private bytes: number;
  private full = false;
  private truncated = false;
  private rows: unknown[][] = [];

  constructor(private columns: string[]) {
    this.bytes = Buffer.byteLength(JSON.stringify(columns)) + 256;
  }

  push(row: unknown[]) {
    if (this.full || this.rows.length >= maxRows) {
      this.truncated = this.full = true;
      return false;
    }
    // Driver row events run outside the query Promise. A malformed value must
    // never abort a committed mutation or escape the event handler.
    try { return this.append(row); }
    catch {
      this.truncated = this.full = true;
      return false;
    }
  }

  private append(row: unknown[]) {
    const data = row.map(cell => {
      if (Buffer.isBuffer(cell)) {
        if (cell.length > 64) this.truncated = true;
        return '0x' + cell.subarray(0, 64).toString('hex') + (cell.length > 64 ? '…' : '');
      }
      if (cell && typeof cell === 'object' && !(cell instanceof Date)) {
        // Avoid returning deeply nested objects to the HTTP serializer and UI.
        cell = JSON.stringify(cell);
      }
      if (typeof cell === 'bigint') return String(cell);
      if (typeof cell === 'string' && cell.length > 8192) {
        this.truncated = true;
        return cell.slice(0, 8192) + '…';
      }
      return cell;
    });
    this.bytes += Buffer.byteLength(JSON.stringify(data)) + 1;
    if (this.bytes > maxBytes) {
      this.truncated = this.full = true;
      return false;
    }
    this.rows.push(data);
    return true;
  }

  finish(affected: number | null = null): Result {
    return { columns: this.columns, rows: this.rows, affected, truncated: this.truncated };
  }
}

export function result(columns: string[], rows: unknown[][], affected: number | null = null, mode: QueryMode = 'metadata'): Result {
  if (mode === 'metadata') return { columns, rows, affected, truncated: false };
  const buffer = new ResultBuffer(columns);
  for (const row of rows) if (!buffer.push(row)) break;
  return buffer.finish(affected);
}

import type { ActiveConnection } from '../../connections/store.js';
import type { ObjectRef } from '../../../../../packages/contracts/index.js';
import * as metadata from './queries.js';

type Entry = { data: unknown; bytes: number; expires: number };
type Pending = { task: Promise<unknown>; controller: AbortController; readers: number };

export class Catalog {
  private cache = new Map<string, Entry>();
  private pending = new Map<string, Pending>();
  bytes = 0;
  loads = 0;

  constructor(private capacity: number, private source = metadata) {}

  invalidate(version: string) {
    for (const key of this.cache.keys()) if (key.startsWith(version + ':')) this.remove(key);
    for (const [key, job] of this.pending) if (key.startsWith(version + ':')) {
      this.pending.delete(key);
      job.controller.abort();
    }
  }

  private remove(key: string) {
    this.bytes -= this.cache.get(key)?.bytes ?? 0;
    this.cache.delete(key);
  }

  private async read<T>(c: ActiveConnection, args: unknown[], minutes: number, load: (config: ActiveConnection) => Promise<T>): Promise<T> {
    const { signal } = c;
    signal?.throwIfAborted();
    const key = c.revision + ':' + JSON.stringify([c.id, ...args]);
    const cached = this.cache.get(key);
    if (cached) {
      this.remove(key);
      if (cached.expires > Date.now()) {
        this.cache.set(key, cached);
        this.bytes += cached.bytes;
        return cached.data as T;
      }
    }
    let job = this.pending.get(key);
    if (!job) {
      const controller = new AbortController();
      this.loads++;
      const task = Promise.resolve().then(() => load({ ...c, signal: controller.signal })).then(data => {
        controller.signal.throwIfAborted();
        const bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(data)) + 128;
        if (bytes <= this.capacity) {
          while (this.bytes + bytes > this.capacity) this.remove(this.cache.keys().next().value!);
          this.cache.set(key, { data, bytes, expires: Date.now() + minutes * 60_000 });
          this.bytes += bytes;
        }
        return data;
      }).finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
      });
      job = { controller, task, readers: 0 };
      this.pending.set(key, job);
    }
    job.readers++;
    let stop: () => void = () => {};
    try {
      const task = job.task as Promise<T>;
      if (!signal) return await task;
      return await Promise.race([task, new Promise<never>((_, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
      })]);
    } finally {
      signal?.removeEventListener('abort', stop);
      if (--job.readers === 0 && this.pending.get(key) === job) {
        this.pending.delete(key);
        job.controller.abort();
      }
    }
  }

  schemas(c: ActiveConnection) {
    return this.read(c, ['schemas'], 10, config => this.source.schemas(config));
  }
  objects(c: ActiveConnection, schema: string, term = '', offset = 0) {
    return this.read(c, ['objects', schema, term, offset], 5, config => this.source.objects(config, schema, term, offset));
  }
  findByColumn(c: ActiveConnection, schema: string, term: string) {
    return this.read(c, ['fields', schema, term], 5, config => this.source.findByColumn(config, schema, term));
  }
  describe(c: ActiveConnection, ref: ObjectRef, full = false) {
    return this.read(c, ['describe', ref.schema, ref.name, full], 10, config => this.source.describe(config, ref, full));
  }
}

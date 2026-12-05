import { RequestError } from '../../connections/store.js';
import { z } from 'zod';

export const limits = z.object({
  perConnection: z.number().int().positive().default(5),
  total: z.number().int().positive().default(50),
  idleMs: z.number().int().positive().default(300_000),
  waitMs: z.number().int().positive().default(5000),
  timeoutMs: z.number().int().positive().default(30_000),
  cacheMB: z.number().int().positive().default(256),
});
export type Limits = z.infer<typeof limits>;
export type Resource = { healthy?(): boolean; close(): Promise<void>; reset?(): Promise<void>; cancel?(): Promise<void> };
type Entry<T> = { key: string; value?: T; idle?: number; retired?: boolean; closing?: Promise<void> };

export class Pool<T extends Resource> {
  private entries = new Set<Entry<T>>();
  private waiters = new Set<() => void>();
  private timer: NodeJS.Timeout;
  private stopped = false;
  private retired = new Set<string>();
  created = 0;
  get size() { return this.entries.size; }

  constructor(readonly options: Limits) {
    this.timer = setInterval(() => {
      for (const entry of this.entries) {
        if (entry.idle && Date.now() - entry.idle >= options.idleMs) void this.drop(entry);
      }
    }, Math.min(options.idleMs, 5000)).unref();
  }

  private wake() { for (const resolve of [...this.waiters]) resolve(); }

  private drop(entry: Entry<T>) {
    entry.retired = true;
    return entry.closing ??= Promise.resolve().then(() => entry.value?.close()).catch(() => {}).finally(() => {
      this.entries.delete(entry);
      this.wake();
    });
  }

  async control(key: string, run: () => Promise<void>) {
    if (this.stopped || this.size >= this.options.total ||
        [...this.entries].filter(e => e.key === key).length >= this.options.perConnection) return;
    const entry: Entry<T> = { key };
    this.entries.add(entry);
    try { await run(); } finally { this.entries.delete(entry); this.wake(); }
  }

  activate(key: string) { this.retired.delete(key); }

  retire(key: string) {
    this.retired.add(key);
    if (this.retired.size > 1024) this.retired.delete(this.retired.values().next().value!);
    for (const entry of this.entries) if (entry.key === key) {
      entry.retired = true;
      if (entry.idle) void this.drop(entry);
    }
    this.wake();
  }

  async close() {
    clearInterval(this.timer);
    this.stopped = true;
    this.wake();
    await Promise.all([...this.entries].map(entry => this.drop(entry)));
  }

  private async open(key: string, create: () => Promise<T>, until: number, signal?: AbortSignal) {
    const entry: Entry<T> = { key };
    this.entries.add(entry);
    // Keep an abandoned handshake counted until its socket has actually closed.
    const opening = Promise.resolve().then(create).then(async value => {
      entry.value = value;
      this.created++;
      if (entry.retired || this.stopped) {
        await value.close();
        throw new RequestError(409, '连接配置已失效');
      }
      return entry;
    }).catch(error => {
      this.entries.delete(entry);
      this.wake();
      throw error;
    });
    let timer: NodeJS.Timeout | undefined;
    let abort = () => {};
    try {
      return await Promise.race([opening, new Promise<never>((_, reject) => {
        const abandon = (reason: unknown) => {
          entry.retired = true;
          if (entry.value) void this.drop(entry);
          reject(reason);
        };
        timer = setTimeout(() => abandon(new RequestError(503, '建立连接超时')), until - Date.now());
        abort = () => abandon(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
      })]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  private async acquire(key: string, create: () => Promise<T>, signal?: AbortSignal): Promise<Entry<T>> {
    const until = Date.now() + this.options.waitMs;
    for (;;) {
      signal?.throwIfAborted();
      if (this.stopped || this.retired.has(key)) throw new RequestError(409, '连接已失效，请刷新');
      if (Date.now() >= until) throw new RequestError(503, '连接池繁忙，等待超时');
      const same = [...this.entries].filter(e => e.key === key);
      const idle = same.find(e => e.idle && !e.retired);
      if (idle) {
        if (idle.value?.healthy?.() === false) { await this.drop(idle); continue; }
        idle.idle = undefined;
        return idle;
      }
      if (same.length < this.options.perConnection) {
        if (this.size < this.options.total) return this.open(key, create, until, signal);
        const victim = [...this.entries].find(e => e.idle && !e.retired);
        if (victim) { await this.drop(victim); continue; }
      }
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, until - Date.now());
        this.waiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  async use<R>(key: string, create: () => Promise<T>, run: (value: T) => Promise<R>, signal?: AbortSignal) {
    const entry = await this.acquire(key, create, signal);
    const value = entry.value!;
    let reusable = false;
    let cancellation: Promise<void> | undefined;
    const abort = () => {
      entry.retired = true;
      cancellation = (value.cancel?.() ?? Promise.resolve()).catch(() => {}).then(() => this.drop(entry));
    };
    try {
      signal?.throwIfAborted();
      signal?.addEventListener('abort', abort, { once: true });
      if (entry.retired) throw new RequestError(409, '连接配置已变更');
      const result = await run(value);
      signal?.throwIfAborted();
      reusable = true;
      return result;
    } finally {
      signal?.removeEventListener('abort', abort);
      if (cancellation) await cancellation;
      else {
        if (reusable && !entry.retired && value.reset) {
          try { await value.reset(); } catch { reusable = false; }
        }
        if (!reusable || entry.retired || !value.reset) await this.drop(entry);
        else { entry.idle = Date.now(); this.wake(); }
      }
    }
  }
}

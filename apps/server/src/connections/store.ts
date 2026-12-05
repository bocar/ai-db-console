import { mkdir, lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Session } from '../db/index.js';
import type { Pool } from '../db/pool/pool.js';
import { constants, watch, type FSWatcher } from 'node:fs';
import { connectionInput, type ConnectionInput, type ConnectionSummary } from '../../../../packages/contracts/index.js';

const storedConnection = connectionInput.safeExtend({
  id: z.string().uuid(),
  revision: z.string().uuid(),
  secret: z.string().optional(),
}).transform(({ password, secret, ...details }) => ({ ...details, secret: secret ?? password }));
type StoredConnection = z.infer<typeof storedConnection>;
export type ActiveConnection = Omit<StoredConnection, 'secret'> & { password: string; pool?: Pool<Session>; signal?: AbortSignal };
export type PasswordStorage = { seal(value: string): Promise<string>; open(value: string): Promise<string> };

export class RequestError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export class Connections {
  private readonly versionKey = randomBytes(32);
  private queue: Promise<unknown> = Promise.resolve();

  private snapshot?: { stamp: string; items: StoredConnection[] };
  private watcher?: FSWatcher;
  private dirty = true;
  private generation = new WeakMap<StoredConnection, string>();

  constructor(private path: string, private passwords?: PasswordStorage, private retire?: (revision: string) => void) {}

  async start() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const invalidate = () => {
      this.dirty = true;
      void this.serializedRead().catch(() => { /* The next request reports the configuration error. */ });
    };
    this.watcher = watch(dirname(this.path), { persistent: false }, (_, name) => {
      if (!name || name === basename(this.path)) invalidate();
    });
    this.watcher.on('error', invalidate);
    await this.list();
  }

  close() { this.watcher?.close(); }

  private publish(items: StoredConnection[], stamp: string) {
    const versions = new Set(items.map(item => this.version(item)));
    for (const old of this.snapshot?.items ?? []) {
      const version = this.version(old);
      if (!versions.has(version)) this.retire?.(version);
    }
    this.snapshot = { stamp, items };
    return items;
  }


  private async read(): Promise<StoredConnection[]> {
    try {
      const current = await lstat(this.path, { bigint: true });
      const stamp = [current.ino, current.mtimeNs, current.ctimeNs, current.size].join('/');
      if (!this.dirty && this.snapshot?.stamp === stamp) return this.snapshot.items;
      this.dirty = false;
      const file = await open(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error('连接配置必须是普通文件');
        if (process.geteuid) {
          if (stat.uid !== process.geteuid()) throw new RequestError(500, '连接配置文件必须归运行用户所有');
          if ((stat.mode & 0o777) !== 0o600) await file.chmod(0o600);
        }
        const data = storedConnection.array().safeParse(JSON.parse(await file.readFile('utf8')));
        if (!data.success) throw new RequestError(500, '连接配置格式错误，请检查配置文件');
        if (new Set(data.data.map(item => item.id)).size !== data.data.length) throw new RequestError(500, '连接编号重复');
        return this.publish(data.data, stamp);
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.publish([], 'missing');
      this.dirty = true;
      this.publish([], 'invalid');
      throw error;
    }
  }

  // A hand-edited file may retain the stored UUID even when the target changes.
  private version(item: StoredConnection) {
    let version = this.generation.get(item);
    if (!version) {
      version = createHmac('sha256', this.versionKey).update(JSON.stringify(item)).digest('hex');
      this.generation.set(item, version);
    }
    return version;
  }

  private summary(item: StoredConnection): ConnectionSummary {
    const { id, name, engine, host, port, database, user, tls, aiEnabled, secret } = item;
    const targetId = createHash('sha256').update(JSON.stringify([engine, host, port, database, user, tls])).digest('hex');
    return { id, targetId, revision: this.version(item), name, engine, host, port, database, user, tls, aiEnabled, hasPassword: Boolean(secret) };
  }

  private serializedRead() {
    const read = this.queue.then(() => this.read());
    this.queue = read.catch(() => undefined);
    return read;
  }

  async list() { return (await this.serializedRead()).map((item) => this.summary(item)); }

  async get(id: string, revision?: string): Promise<ActiveConnection> {
    const stored = (await this.serializedRead()).find((item) => item.id === id);
    if (!stored) throw new RequestError(404, '连接不存在');
    if (revision !== undefined && revision !== this.version(stored)) throw new RequestError(409, '连接配置已变更，请重新选择连接并核对目标数据库');
    const password = stored.secret && this.passwords ? await this.passwords.open(stored.secret) : stored.secret;
    const version = this.version(stored);
    if (!this.snapshot?.items.some(item => this.version(item) === version)) throw new RequestError(409, '连接配置已变更');
    const { secret: _secret, ...details } = stored;
    return { ...details, revision: this.version(stored), password: password ?? '' };
  }

  save(input: ConnectionInput, id?: string, revision?: string): Promise<ConnectionSummary> {
    return this.change(async (items) => {
      const old = items.find((item) => item.id === id);
      if (id && !old) throw new RequestError(404, '连接不存在');
      if (old && revision !== this.version(old)) throw new RequestError(409, '连接已变更，请重新加载');
      const { password, ...details } = input;
      const secret = password === undefined ? old?.secret : password && this.passwords ? await this.passwords.seal(password) : password;
      const stored = storedConnection.parse({ ...details, id: id ?? randomUUID(), revision: randomUUID(), secret });
      await this.write([...items.filter((item) => item.id !== id), stored]);
      return this.summary(stored);
    });
  }

  remove(id: string, revision: string): Promise<void> {
    return this.change(async (items) => {
      const old = items.find(item => item.id === id);
      if (old && revision !== this.version(old)) throw new RequestError(409, '连接已变更，请重新加载');
      const updated = items.filter((item) => item.id !== id);
      if (updated.length === items.length) throw new RequestError(404, '连接不存在');
      await this.write(updated);
    });
  }

  private change<T>(apply: (items: StoredConnection[]) => Promise<T>): Promise<T> {
    const pending = this.queue.then(async () => apply(await this.read()));
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  private async write(items: StoredConnection[]) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.path);
      this.publish(items, 'written');
      this.dirty = true;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

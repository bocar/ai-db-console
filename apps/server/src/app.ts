import { readCookie, registerAuth } from './auth/session.js';
import { existsSync } from 'node:fs';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import staticFiles from '@fastify/static';
import { z } from 'zod';
import { chatInput, connectionInput, objectRef, queryTask, sqlInput } from '../../../packages/contracts/index.js';
import { Connections, RequestError } from './connections/store.js';
import type { PasswordStorage } from './connections/store.js';
import { database, testConnection } from './db/index.js';
import type { Database, Session } from './db/index.js';
import { Pool, limits, type Limits } from './db/pool/pool.js';
import { Catalog } from './db/metadata/catalog.js';
import { Agent } from './agent/agent.js';
import { SqlExecution } from './execution/sql.js';

const connectionPath = z.object({ id: z.string().uuid() });

export function makeApp(options: {
  limits?: Partial<Limits>; dataPath: string; webPath?: string; administrator?: string; desktopToken?: string; passwords?: PasswordStorage;
  publicOrigin?: string; apiKey?: string; adapter?: Database; agent?: Agent;
}) {
  if (!options.administrator && !options.desktopToken) throw new Error('请设置 AI_DB_ADMIN_PASSWORD');
  const app = Fastify({ bodyLimit: 128_000, logger: false, requestTimeout: 40_000 });
  const settings = limits.parse({ ...(options.desktopToken ? { total: 20, cacheMB: 128 } : {}), ...options.limits });
  const pool = new Pool<Session>(settings);
  const catalog = new Catalog(settings.cacheMB * 1024 ** 2);
  const lifetime = new Map<string, AbortController>();
  const queries = new Map<string, AbortController>();
  const connections = new Connections(options.dataPath, options.passwords, revision => {
    lifetime.get(revision)?.abort(new RequestError(409, '连接配置已变更'));
    lifetime.delete(revision);
    pool.retire(revision);
    catalog.invalidate(revision);
  });
  app.addHook('onReady', () => connections.start());
  app.addHook('onClose', async () => { connections.close(); await pool.close(); });
  const execution = new SqlExecution();
  const agent = options.agent ?? new Agent(options.apiKey, fetch, catalog);
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ message: '请求参数有误，请检查输入' });
    if (error instanceof RequestError) return reply.code(error.statusCode).send({ message: error.message });
    if ((error as { statusCode?: number }).statusCode === 413) return reply.code(413).send({ message: '请求内容过长' });
    const detail = (error as { code?: unknown }).code;
    const code = typeof detail === 'string' && /^[a-z0-9_]{2,30}$/i.test(detail) ? `（${detail}）` : '';
    const mutation = request.url.includes('/execute') && sqlInput.safeParse(request.body).data?.confirmation;
    return reply.code(502).send({ message: mutation ? `执行失败或提交状态未知${code}，请核对数据库状态后再操作` : `操作失败${code}，请检查连接、SQL 或模型配置` });
  });

  registerAuth(app, options);
  app.get('/api/connections', async () => connections.list());
  app.post('/api/connections', async (request, reply) => reply.code(201).send(await connections.save(connectionInput.parse(request.body))));
  const version = (request: FastifyRequest) => z.string().regex(/^[a-f0-9]{64}$/).parse(request.headers['x-connection-version']);
  app.put('/api/connections/:id', async request =>
    connections.save(connectionInput.parse(request.body), connectionPath.parse(request.params).id, version(request)));
  app.delete('/api/connections/:id', async (request, reply) => {
    await connections.remove(connectionPath.parse(request.params).id, version(request));
    return reply.code(204).send();
  });

  async function load(request: FastifyRequest, reply: FastifyReply, revision = version(request), cancellable = true) {
    const controller = new AbortController();
    if (cancellable) reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    const connection = await connections.get(connectionPath.parse(request.params).id, revision);
    pool.activate(connection.revision);
    if (!lifetime.has(revision)) lifetime.set(revision, new AbortController());
    const signal = cancellable ? AbortSignal.any([controller.signal, lifetime.get(revision)!.signal]) : controller.signal;
    return { ...connection, pool, signal };
  }

  app.post('/api/connections/:id/test', async (request, reply) => {
    await testConnection(await load(request, reply));
    return { ok: true };
  });
  app.get('/api/connections/:id/schemas', async (request, reply) => catalog.schemas(await load(request, reply)));
  app.post('/api/connections/:id/refresh', async (request, reply) => {
    catalog.invalidate((await load(request, reply)).revision);
    return { ok: true };
  });
  app.get('/api/connections/:id/objects', async (request, reply) => {
    const { schema, search, offset } = z.object({
      schema: objectRef.shape.schema, search: z.string().max(128).default(''),
      offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
    }).parse(request.query);
    return catalog.objects(await load(request, reply), schema, search, offset);
  });
  app.get('/api/connections/:id/structure', async (request, reply) => {
    const query = objectRef.extend({ detail: z.enum(['full', 'basic']).default('full') }).parse(request.query);
    return catalog.describe(await load(request, reply), query, query.detail === 'full');
  });
  const taskKey = (request: FastifyRequest, task: string) =>
    JSON.stringify([readCookie(request.headers.cookie), connectionPath.parse(request.params).id, task]);

  app.post('/api/connections/:id/cancel', async request => {
    const { task } = z.object({ task: queryTask }).parse(request.body);
    const running = queries.get(taskKey(request, task));
    running?.abort();
    return { requested: Boolean(running) };
  });

  app.post('/api/connections/:id/execute', async (request, reply) => {
    const { revision, schema, sql, confirmation, task } = sqlInput.parse(request.body);
    const connection = await load(request, reply, revision, !confirmation);
    const key = task && !confirmation ? taskKey(request, task) : undefined;
    const cancel = new AbortController();
    if (key) {
      if (queries.has(key)) throw new RequestError(409, '查询编号重复');
      queries.set(key, cancel);
      connection.signal = AbortSignal.any([connection.signal, cancel.signal]);
    }
    try {
      const result = await execution.execute(readCookie(request.headers.cookie)!, connection, options.adapter ?? database, schema, sql, confirmation);
      if (result.status === 'ok' && result.operation === 'CREATE TABLE') catalog.invalidate(revision);
      return result;
    } catch (error) {
      if (cancel.signal.aborted) {
        const code = (error as { code?: string }).code;
        const stopped = code === '57014' || code === 'ER_QUERY_INTERRUPTED';
        throw new RequestError(409, stopped ? '数据库已确认停止查询' : '已取消等待，数据库停止状态未知');
      }
      throw error;
    } finally {
      if (key) queries.delete(key);
    }
  });
  app.post('/api/connections/:id/chat', async (request, reply) =>
    agent.chat(readCookie(request.headers.cookie)!, await load(request, reply), chatInput.parse(request.body)));
  if (options.webPath && existsSync(options.webPath)) app.register(staticFiles, { root: options.webPath });
  return app;
}

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RequestError } from '../connections/store.js';

const cookie = 'aidb_session';
const cookiePrefix = `${cookie}=`;

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function same(one: string, two: string): boolean {
  return timingSafeEqual(hash(one), hash(two));
}

export function readCookie(headers?: string): string | undefined {
  if (!headers) return;
  for (const part of headers.split(';')) {
    const entry = part.trim();
    if (entry.startsWith(cookiePrefix)) return entry.slice(cookiePrefix.length);
  }
}

export function registerAuth(app: FastifyInstance, options: {
  desktopToken?: string; administrator?: string; publicOrigin?: string;
}): void {
  const sessions = new Map<string, number>();
  const attempts = new Map<string, { count: number; until: number }>();
  const setCookie = (value: string, age: number) => `${cookiePrefix}${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}` +
    (options.publicOrigin?.startsWith('https:') ? '; Secure' : '');

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    // Fastify decodes the request path before routing. Authenticate the matched route.
    const route = request.routeOptions.url;
    if (!route?.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
    const origin = options.publicOrigin ?? `http://${request.headers.host}`;
    if (request.headers.origin && request.headers.origin !== origin) throw new RequestError(403, '请求来源无效');
    if (request.method === 'POST' && route === '/api/login') return;
    const token = readCookie(request.headers.cookie);
    if (token && (token === options.desktopToken || (sessions.get(token) ?? 0) > Date.now())) return;
    throw new RequestError(401, '请先登录');
  });

  app.post('/api/login', async (request, reply) => {
    const { password } = z.object({ password: z.string().max(4096) }).parse(request.body);
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key);
    const attempt = attempts.get(request.ip) ?? { count: 0, until: now + 60_000 };
    if (attempt.count >= 8 || attempts.size >= 1024) throw new RequestError(429, '登录请求过多，请稍后重试');
    if (!options.administrator || !same(password, options.administrator)) {
      attempts.set(request.ip, { ...attempt, count: attempt.count + 1 });
      throw new RequestError(401, '管理员密码错误');
    }
    attempts.delete(request.ip);
    for (const [token, expiry] of sessions) if (expiry <= now) sessions.delete(token);
    while (sessions.size >= 20) sessions.delete(sessions.keys().next().value!);
    const token = randomUUID();
    sessions.set(token, now + 8 * 3_600_000);
    return reply.header('Set-Cookie', setCookie(token, 8 * 3600)).send({ ok: true });
  });
  app.post('/api/logout', async (request, reply) => {
    sessions.delete(readCookie(request.headers.cookie) ?? '');
    return reply.header('Set-Cookie', setCookie('', 0)).send({ ok: true });
  });
  app.get('/api/session', async () => ({ desktop: Boolean(options.desktopToken) }));
}

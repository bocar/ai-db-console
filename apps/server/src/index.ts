import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeApp } from './app.js';
import type { PasswordStorage } from './connections/store.js';

type DesktopPort = {
  postMessage(value: unknown): void;
  on(event: 'message', listener: (message: { data: { id: string; value?: string } }) => void): void;
};

const desktopPort = (process as NodeJS.Process & { parentPort?: DesktopPort }).parentPort;
const desktopToken = desktopPort ? process.env.AI_DB_DESKTOP_TOKEN : undefined;

function desktopPasswords(port: DesktopPort): PasswordStorage {
  const operations = new Map<string, (value?: string) => void>();
  port.on('message', ({ data }) => operations.get(data.id)?.(data.value));
  const request = (operation: 'seal' | 'open', value: string) => new Promise<string>((success, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => operations.get(id)?.(), 5000);
    operations.set(id, (result) => {
      clearTimeout(timer);
      operations.delete(id);
      if (result === undefined) reject(new Error('系统凭据存储不可用'));
      else success(result);
    });
    port.postMessage({ id, operation, value });
  });
  return { seal: (value) => request('seal', value), open: (value) => request('open', value) };
}

async function start() {
  const directory = resolve(process.env.AI_DB_DATA_DIR ?? 'data');
  const settings = await readFile(resolve(directory, 'performance.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  const app = makeApp({
    limits: JSON.parse(settings),
    dataPath: resolve(process.env.AI_DB_DATA_DIR ?? 'data', 'connections.json'),
    webPath: fileURLToPath(new URL('../web', import.meta.url)),
    administrator: desktopToken ? undefined : process.env.AI_DB_ADMIN_PASSWORD,
    desktopToken,
    passwords: desktopToken && desktopPort ? desktopPasswords(desktopPort) : undefined,
    publicOrigin: desktopToken ? undefined : process.env.AI_DB_PUBLIC_ORIGIN,
    apiKey: process.env.DEEPSEEK_API_KEY,
  });
  const origin = await app.listen({ port: desktopToken ? 0 : Number(process.env.PORT ?? 8080),
    host: desktopToken ? '127.0.0.1' : process.env.HOST ?? '127.0.0.1' });
  if (desktopPort) desktopPort.postMessage({ origin });
  else process.stdout.write(`AI DB Console ${origin}\n`);
  process.once('SIGTERM', () => { void app.close(); });
  process.once('SIGINT', () => { void app.close(); });
}

start().catch(() => {
  process.stderr.write('AI DB Console 启动失败，请检查启动配置、目录权限和端口。\n');
  process.exit(1);
});

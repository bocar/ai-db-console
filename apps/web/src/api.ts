import { ref } from 'vue';

export const status = ref<'loading' | 'login' | 'ready'>('loading');
export const error = ref('');
export const info = ref('');

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, revision?: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, { method, signal,
    headers: { ...(revision ? { 'x-connection-version': revision } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { message?: string } | null;
    if (response.status === 401 && path !== '/login') status.value = 'login';
    throw new ApiError(response.status, payload?.message ?? '请求失败，请重试');
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export function alertError(reason: unknown) { error.value = reason instanceof Error ? reason.message : '操作失败，请重试'; }
export function resetNotice() { error.value = ''; info.value = ''; }
export const path = (id: string) => `/connections/${encodeURIComponent(id)}`;

import { reactive, ref, type Ref } from 'vue';
import type { ConnectionSummary, SqlOutcome } from '../../../../packages/contracts/index.js';
import { error } from '../api';

export type SavedTab = { title: string; connectionId: string; targetId?: string; database: string; schema: string; sql: string };
export type Tab = SavedTab & {
  id: number; busy: boolean; writing: number; touched: number; evicted: boolean;
  result?: Extract<SqlOutcome, { status: 'ok' }>; bytes: number;
  notice: string; failed: boolean; completionEpoch: number;
  view?: { lineNumber: number; column: number; scrollTop: number; scrollLeft: number };
  previous: { task: number; target: string; message: string; failed: boolean; bytes?: number;
    result?: Extract<SqlOutcome, { status: 'ok' }> }[];
};

declare global {
  interface Window { desktopWorkspace?: { read(): string | null; save(value: string): boolean } }
}

const storageKey = 'aidb.workspace.v1';
const storage = {
  read() { return window.desktopWorkspace ? window.desktopWorkspace.read() : localStorage.getItem(storageKey); },
  save(value: string) {
    if (window.desktopWorkspace) {
      if (!window.desktopWorkspace.save(value)) throw Error('保存失败');
    } else localStorage.setItem(storageKey, value);
  },
};

export function previousBytes(tab: Tab) {
  return tab.previous.reduce((total, entry) => total + (entry.bytes ?? 0), 0);
}

export function notice(tab: Tab, message = '', failed = false) {
  tab.notice = message;
  tab.failed = failed;
}

export function useTabs(connections: Ref<ConnectionSummary[]>) {
  const tabs = ref<Tab[]>([]);
  const active = ref(0);
  const restore = ref(true);
  let counter = 0;
  let order = 0;
  let readFailed = false;

  function select(tab: Tab) {
    active.value = tab.id;
    tab.touched = ++order;
  }

  function add(saved?: SavedTab) {
    if (tabs.value.length >= 30) return;
    const current = tabs.value.find(t => t.id === active.value);
    const id = ++counter;
    const tab: Tab = reactive({
      id, title: saved?.title ?? '查询 ' + id, connectionId: saved?.connectionId ?? current?.connectionId ?? connections.value[0]?.id ?? '',
      targetId: saved ? saved.targetId : current?.targetId,
      database: saved?.database ?? current?.database ?? '', schema: saved?.schema ?? current?.schema ?? '', sql: saved?.sql ?? '',
      busy: false, writing: 0, previous: [], evicted: false, touched: 0, bytes: 0, notice: '', failed: false, completionEpoch: 0,
    });
    tabs.value.push(tab);
    select(tab);
  }

  function remove(tab: Tab) {
    if (tab.writing) { window.alert('变更正在执行，请等待结果后关闭。'); return; }
    if (tab.sql.trim() && !window.confirm('关闭「' + tab.title + '」并移除其中的 SQL？')) return;
    const index = tabs.value.indexOf(tab);
    tabs.value.splice(index, 1);
    if (!tabs.value.length) add();
    else if (active.value === tab.id) select(tabs.value[Math.min(index, tabs.value.length - 1)]);
  }

  function clearRecovery() {
    readFailed = false;
    restore.value = false;
    persist();
  }

  function persist() {
    if (!tabs.value.length || readFailed) return;
    try {
      const saved = tabs.value.map(({ title, connectionId, targetId, database, schema, sql }) => ({ title, connectionId, targetId, database, schema, sql }));
      storage.save(JSON.stringify(restore.value ? { tabs: saved, active: tabs.value.findIndex(t => t.id === active.value) } : { disabled: true }));
    } catch { error.value = '工作标签页保存失败，请检查本地空间和权限'; }
  }

  function initialize() {
    tabs.value = [];
    try {
      const source = storage.read();
      if (source === null && window.desktopWorkspace) throw Error('读取失败');
      const state = source ? JSON.parse(source) : { tabs: [] };
      if (!state.disabled && (!Array.isArray(state.tabs) || state.tabs.some((saved: SavedTab) =>
        !saved || !['title','connectionId','database','schema','sql'].every(k => typeof saved[k as keyof SavedTab] === 'string')))) {
        throw Error('工作区格式错误');
      }
      readFailed = false;
      restore.value = !state.disabled;
      if (restore.value && Array.isArray(state.tabs)) {
        for (const saved of state.tabs.slice(0, 30)) {
          add(saved);
        }
        const tab = tabs.value[state.active];
        if (tab) select(tab);
      }
    } catch {
      readFailed = true;
      restore.value = false;
      error.value = '无法读取上次工作区，已暂停自动保存。请修复后重启，或清除恢复记录后重新开启。';
    }
    if (!tabs.value.length) add();
  }

  function limitResults(tab: Tab) {
    const bytes = (value: unknown) => value ? new TextEncoder().encode(JSON.stringify(value)).length : 0;
    for (const old of tab.previous) old.bytes ??= bytes(old.result);
    tab.bytes = bytes(tab.result) + previousBytes(tab);
    while (tab.bytes > 64 * 1024 ** 2) {
      const old = tab.previous.find(entry => entry.bytes);
      if (!old) break;
      tab.bytes -= old.bytes!;
      old.result = undefined;
      old.bytes = 0;
      tab.evicted = true;
    }
    let total = tabs.value.reduce((n, t) => n + t.bytes, 0);
    for (const old of [...tabs.value].sort((a,b) => a.touched - b.touched)) {
      if (total <= 128 * 1024 ** 2) break;
      if (!old.bytes || old === tab || old.id === active.value) continue;
      total -= old.bytes;
      old.result = undefined;
      for (const entry of old.previous) {
        entry.result = undefined;
        entry.bytes = 0;
      }
      old.bytes = 0;
      old.evicted = true;
    }
  }

  return { tabs, active, restore, add, select, remove, initialize, persist, clearRecovery, limitResults };
}

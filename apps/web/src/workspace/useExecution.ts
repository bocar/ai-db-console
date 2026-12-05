import { markRaw, nextTick, onUnmounted, ref, toRef, type Ref } from 'vue';
import type { ConnectionSummary, SqlOutcome } from '../../../../packages/contracts/index.js';
import { api, path } from '../api';
import { notice, previousBytes, type Tab } from './tabs';

type Selection = Pick<ConnectionSummary, 'id' | 'revision'> & { schema: string; sql: string; target: string };
type Pending = Selection & Extract<SqlOutcome, { status: 'confirm' }>;

export function useExecution(tab: Tab, connection: Ref<ConnectionSummary | undefined>, schema: Ref<string>,
  refresh: () => Promise<void>, record: (tab: Tab) => void) {
  const sql = toRef(tab, 'sql');
  const result = toRef(tab, 'result');
  const confirmation = ref<HTMLDialogElement>();
  const pending = ref<Pending>();
  let context = 0;
  let sequence = 0;
  const submitting = ref(false);
  let query: AbortController | undefined;
  let task = '';

  function resetExecution() {
    context++;
    query?.abort();
    query = undefined;
    tab.busy = false;
    submitting.value = false;
    tab.evicted = false;
    tab.bytes = previousBytes(tab);
    result.value = undefined;
    pending.value = undefined;
    confirmation.value?.close();
  }
  onUnmounted(resetExecution);

  async function cancel() {
    if (!query || !connection.value) return;
    const current = query;
    notice(tab, '已请求取消，等待数据库响应');
    try {
      const response = await api<{ requested: boolean }>(path(connection.value.id) + '/cancel', 'POST', { task });
      if (current !== query || response.requested) return;
    } catch {
      if (current !== query) return;
    }
    resetExecution();
    notice(tab, '已取消等待，数据库停止状态未知');
  }

  async function execute(confirmed = false) {
    const current = connection.value;
    if (tab.busy || !current || !schema.value || !sql.value.trim()) return;
    const { id, revision, name, host, port, user, database } = current;
    const selection: Selection = { id, revision, schema: schema.value, sql: sql.value.trim(),
      target: [name, user + '@' + host + ':' + port, database, schema.value].filter(Boolean).join(' / ') };
    const token = confirmed ? pending.value : undefined;
    if (confirmed && (!token || token.revision !== revision || token.id !== id ||
        token.schema !== selection.schema || token.sql !== selection.sql)) {
      confirmation.value?.close();
      notice(tab, '连接或 SQL 已变更，请重新执行', true);
      return;
    }
    pending.value = undefined;
    confirmation.value?.close();
    notice(tab);
    result.value = undefined;
    tab.evicted = false;
    tab.bytes = previousBytes(tab);
    tab.busy = true;
    const epoch = context;
    const number = ++sequence;
    if (confirmed) {
      tab.writing++;
      submitting.value = true;
      tab.previous.push({ task: number, target: selection.target, message: '提交中', failed: false });
    }
    else {
      query = new AbortController();
      task = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    try {
      const response = await api<SqlOutcome>(path(id) + '/execute', 'POST', {
        task: confirmed ? undefined : task, revision, schema: selection.schema, sql: selection.sql, confirmation: token?.confirmation,
      }, revision, confirmed ? undefined : query?.signal);
      if (response.status === 'confirm') {
        if (epoch !== context) return;
        pending.value = { ...selection, ...response };
        await nextTick();
        if (epoch === context && pending.value) confirmation.value?.showModal();
        return;
      }
      if (epoch !== context) {
        if (confirmed) {
          Object.assign(tab.previous.find(entry => entry.task === number)!, { message: '执行成功，影响 ' + (response.affected ?? 0) + ' 行' + (response.truncated ? '（已截断）' : ''),
            failed: false, result: markRaw(response), bytes: undefined });
          record(tab);
        }
        return;
      }
      result.value = markRaw(response);
      record(tab);
      if (response.operation === 'CREATE TABLE') {
        tab.completionEpoch++;
        void refresh();
      }
    } catch (e) {
      const message = confirmed && e instanceof TypeError ? '连接中断，提交状态未知，请核对原数据库后再操作' :
        e instanceof Error ? e.message : '执行失败';
      if (epoch === context) notice(tab, message, true);
      else if (confirmed) {
        Object.assign(tab.previous.find(entry => entry.task === number)!, { message, failed: true });
        record(tab);
      }
    } finally {
      if (confirmed) {
        tab.writing--;
        if (epoch === context) {
          submitting.value = false;
          tab.previous = tab.previous.filter(entry => entry.task !== number);
        }
      }
      if (epoch === context) { tab.busy = false; query = undefined; }
    }
  }
  return { sql, submitting, result, confirmation, pending, execute, resetExecution, cancel };
}

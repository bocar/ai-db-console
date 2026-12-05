import { nextTick, ref, onUnmounted, watch, toRef, type Ref } from 'vue';
import type { ConnectionInput, ConnectionSummary, DbObject, DbStructure, Engine } from '../../../../packages/contracts/index.js';
import { api, path } from '../api';
import { notice, type Tab } from '../workspace/tabs';

const ports: Record<Engine, number> = { mysql: 3306, tidb: 4000, postgresql: 5432, dm8: 5236 };

export function useConnections(tab: Tab, connections: Ref<ConnectionSummary[]>, onReset: () => void, showStructure: () => void) {
  const connectionId = toRef(tab, 'connectionId');
  const connection = ref<ConnectionSummary>();
  const alertError = (e: unknown) => notice(tab, e instanceof Error ? e.message : '操作失败', true);
  const resetNotice = () => notice(tab);
  const more = ref(false);
  let controller = new AbortController();
  let listController = new AbortController();
  let searchTimer: ReturnType<typeof setTimeout>;
  let loadingTimer: ReturnType<typeof setTimeout>;
  const searchWaiting = ref(false);
  const showSearchLoading = ref(false);
  const searchAnnouncement = ref('');
  onUnmounted(() => {
    context++;
    clearTimeout(searchTimer);
    clearTimeout(loadingTimer);
    controller.abort();
    listController.abort();
  });
  const availableSchemas = ref<string[]>([]);
  const schema = toRef(tab, 'schema');
  const search = ref('');
  const objects = ref<DbObject[]>([]);
  const structure = ref<DbStructure>();
  const browsing = ref(false);
  const saving = ref(false);
  const modal = ref<HTMLDialogElement>();
  const editing = ref<ConnectionSummary>();
  const clearPassword = ref(false);
  const form = ref<ConnectionInput>(newConnection());
  let context = 0;
  let resetting = false;
  let objectRequest = 0;
  let structureRequest = 0;

  function newConnection(): ConnectionInput {
    return { name: '', engine: 'mysql', host: '', port: 3306, database: '', user: '', password: '', tls: false, aiEnabled: false };
  }

  function resetWorkspace() {
    context++;
    clearTimeout(searchTimer);
    clearTimeout(loadingTimer);
    controller.abort();
    listController.abort();
    controller = new AbortController();
    more.value = false;
    browsing.value = false;
    searchWaiting.value = false;
    showSearchLoading.value = false;
    searchAnnouncement.value = '';
    structure.value = undefined;
    resetting = true;
    search.value = '';
    resetting = false;
    objects.value = [];
    onReset();
  }

  async function chooseConnection(id: string, requested = '', reload = true) {
    resetNotice();
    resetWorkspace();
    connectionId.value = id;
    connection.value = undefined;
    availableSchemas.value = [];
    schema.value = '';
    if (!id) {
      tab.targetId = undefined;
      tab.database = '';
      return;
    }
    const revision = context;
    try {
      if (reload) {
        const list = await api<ConnectionSummary[]>('/connections', 'GET', undefined, undefined, controller.signal);
        if (context !== revision) return;
        connections.value = list;
      }
      const selected = connections.value.find(item => item.id === id);
      if (!selected) throw new Error('原连接不存在，请重新选择');
      connection.value = selected;
      tab.database = selected.database;
      tab.targetId = selected.targetId;
      const available = await api<string[]>(`${path(id)}/schemas`, 'GET', undefined, selected.revision, controller.signal);
      if (revision !== context) return;
      availableSchemas.value = available;
      const preferred = requested || connection.value?.database || (connection.value?.engine === 'dm8' ? connection.value.user.toUpperCase() : 'public');
      schema.value = (preferred && available.includes(preferred) ? preferred : available.includes('public') ? 'public' : available[0]) ?? '';
      if (requested && schema.value !== requested) {
        schema.value = '';
        throw new Error('原 Schema 不可用，请重新选择');
      }
      await refreshObjects();
    } catch (reason) { if (revision === context) alertError(reason); }
  }

  watch(search, () => {
    if (resetting) return;
    clearTimeout(searchTimer);
    clearTimeout(loadingTimer);
    listController.abort();
    objectRequest++;
    more.value = false;
    browsing.value = true;
    searchWaiting.value = true;
    showSearchLoading.value = false;
    if (search.value) searchTimer = setTimeout(() => void refreshObjects(), 250);
    else void refreshObjects();
  }, { flush: 'sync' });

  async function refreshObjects(append = false) {
    clearTimeout(searchTimer);
    clearTimeout(loadingTimer);
    searchWaiting.value = false;
    showSearchLoading.value = false;
    listController.abort();
    listController = new AbortController();
    if (!connection.value || !schema.value) { browsing.value = false; return; }
    const revision = context;
    const request = ++objectRequest;
    browsing.value = true;
    if (!append) loadingTimer = setTimeout(() => {
      if (request === objectRequest) showSearchLoading.value = true;
    }, 200);
    try {
      const found = await api<DbObject[]>(`${path(connectionId.value)}/objects?${new URLSearchParams({ schema: schema.value, search: search.value, offset: String(append ? objects.value.length : 0) })}`,
        'GET', undefined, connection.value.revision, listController.signal);
      if (revision === context && request === objectRequest) {
        more.value = found.length === 200;
        if (append) objects.value.push(...found);
        else objects.value = found;
        searchAnnouncement.value = objects.value.length
          ? append ? `已加载 ${objects.value.length} 项` : `本次返回 ${found.length} 项`
          : '没有匹配的表或视图';
      }
    } catch (reason) { if (revision === context && request === objectRequest) alertError(reason); }
    finally {
      if (request === objectRequest) {
        clearTimeout(loadingTimer);
        showSearchLoading.value = false;
        browsing.value = false;
      }
    }
  }

  async function selectObject(item: DbObject, full = false) {
    resetNotice();
    const revision = context;
    const request = ++structureRequest;
    try {
      const detail = await api<DbStructure>(`${path(connectionId.value)}/structure?${new URLSearchParams({ schema: item.schema, name: item.name, detail: full ? 'full' : 'basic' })}`, 'GET', undefined, connection.value?.revision, controller.signal);
      if (revision !== context || request !== structureRequest) return;
      structure.value = detail;
      showStructure();
    } catch (reason) { if (revision === context && request === structureRequest) alertError(reason); }
  }

  async function refreshCatalog() {
    const current = connection.value;
    if (!current) return;
    const epoch = context;
    try {
      await api(path(current.id) + '/refresh', 'POST', undefined, current.revision, controller.signal);
      if (context !== epoch) return;
      tab.completionEpoch++;
      const selected = structure.value;
      const available = await api<string[]>(path(current.id) + '/schemas', 'GET', undefined, current.revision, controller.signal);
      if (context !== epoch) return;
      availableSchemas.value = available;
      await refreshObjects();
      if (epoch === context && selected && structure.value === selected) await selectObject(selected, Boolean(selected.ddl));
    } catch (e) { if (epoch === context) alertError(e); }
  }

  async function configure(item?: ConnectionSummary) {
    editing.value = item;
    clearPassword.value = false;
    if (item) {
      const { id: _id, targetId: _targetId, revision: _revision, hasPassword: _hasPassword, ...fields } = item;
      form.value = { ...fields, password: '' };
    } else form.value = newConnection();
    await nextTick();
    modal.value?.showModal();
  }

  function changeEngine() {
    form.value.port = ports[form.value.engine];
    if (form.value.engine === 'dm8') form.value.tls = false;
  }

  async function save() {
    saving.value = true;
    resetNotice();
    try {
      const input = { ...form.value, password: clearPassword.value ? '' : form.value.password || undefined };
      const saved = await api<ConnectionSummary>(editing.value ? path(editing.value.id) : '/connections', editing.value ? 'PUT' : 'POST', input, editing.value?.revision);
      connections.value = await api<ConnectionSummary[]>('/connections');
      modal.value?.close();
      await chooseConnection(saved.id);
      if (!tab.failed) notice(tab, '连接已保存');
    } catch (reason) { alertError(reason); }
    finally { saving.value = false; }
  }

  async function test() {
    if (!connectionId.value) return;
    resetNotice();
    const epoch = context;
    try {
      await api(path(connectionId.value) + '/test', 'POST', undefined, connection.value?.revision, controller.signal);
      if (epoch === context) notice(tab, '数据库连接成功');
    } catch (reason) { if (epoch === context) alertError(reason); }
  }

  async function removeConnection() {
    const current = editing.value;
    if (!current || !window.confirm(`删除连接「${current.name}」？`)) return;
    try {
      await api(path(current.id), 'DELETE', undefined, current.revision);
      connections.value = await api<ConnectionSummary[]>('/connections');
      modal.value?.close();
      await chooseConnection(connections.value[0]?.id ?? '');
    } catch (reason) { alertError(reason); }
  }

  return {
    more, refreshCatalog, connectionId, connection, availableSchemas, schema, search, objects, structure,
    browsing, searchWaiting, showSearchLoading, searchAnnouncement, saving, modal, editing, clearPassword, form, resetWorkspace, chooseConnection,
    refreshObjects, selectObject, configure, changeEngine, save, test, removeConnection,
  };
}

<script setup lang="ts">
import { defineAsyncComponent, ref, watch } from 'vue';
import type { ConnectionSummary, Engine } from '../../../../packages/contracts/index.js';
import { useConnections } from '../explorer/useConnections';
import { useExecution } from './useExecution';
import { notice, type Tab } from './tabs';
import QueryResult from '../results/QueryResult.vue';
import ObjectList from '../explorer/ObjectList.vue';
import SqlChat from '../chat/SqlChat.vue';

const props = defineProps<{ item: Tab; active: boolean; mountedEditor: boolean; record: (tab: Tab) => void }>();
const connections = defineModel<ConnectionSummary[]>('connections', { required: true });
const item = props.item;
const names: Record<Engine, string> = { mysql: 'MySQL', tidb: 'TiDB', postgresql: 'PostgreSQL', dm8: '达梦 DM8' };
const SqlEditor = defineAsyncComponent(() => import('../editor/SqlEditor.vue'));
const tab = ref<'sql' | 'structure'>('sql');
const workspace = ref(0);
const {
  more, refreshCatalog, connectionId, connection, availableSchemas, schema, search, objects, structure,
  browsing, searchWaiting, showSearchLoading, searchAnnouncement, saving, modal, editing, clearPassword, form, resetWorkspace, chooseConnection,
  refreshObjects, selectObject, configure, changeEngine, save, test, removeConnection,
} = useConnections(item, connections, () => {
  workspace.value++;
  tab.value = 'sql';
  resetExecution();
}, () => { tab.value = 'structure'; });
const { sql, submitting, result, confirmation, pending, execute, resetExecution, cancel } = useExecution(item, connection, schema, refreshObjects, props.record);


let initialized = false;
watch(() => props.active, active => {
  if (active && !initialized) {
    initialized = true;
    const saved = connections.value.find(c => c.id === item.connectionId);
    if ((item.targetId && saved?.targetId !== item.targetId) || (item.database && saved?.database !== item.database)) {
      notice(item, '连接目标已变更，请重新选择连接', true);
      item.connectionId = '';
      item.schema = '';
    } else void chooseConnection(item.connectionId, item.schema, false);
  }
  if (!active) confirmation.value?.close();
}, { immediate: true });
watch(pending, async value => {
  if (value && !props.active) {
    pending.value = undefined;
    notice(item, '已切换标签页，请重新发起变更确认');
  }
});
function useSql(value: string) { sql.value = value; tab.value = 'sql'; }
</script>

<template>
  <div v-if="item.notice && !modal?.open" class="notification" :class="{ error: item.failed }" role="status">
    {{ item.notice }}
    <button v-if="item.failed && connectionId" class="quiet" @click="chooseConnection(connectionId, schema)">重新加载连接</button>
  </div>
  <div v-for="(entry, index) in item.previous" :key="entry.task" class="notification" :class="{ error: entry.failed }">
    任务 {{ entry.task }} · {{ entry.target }} · {{ entry.message }}
    <button v-if="entry.message !== '提交中'" class="quiet" @click="item.previous.splice(index, 1); record(item)">关闭</button>
    <details v-if="entry.result?.columns.length">
      <summary>查看原连接返回结果</summary>
      <pre style="max-height: 180px">{{ JSON.stringify(entry.result, null, 2) }}</pre>
    </details>
  </div>
  <main class="workspace">
    <aside class="navigator" aria-label="数据库导航">
      <div class="pane-heading"><h1>数据库</h1><button class="quiet new-connection" @click="configure()"><svg class="button-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>新建连接</button></div>
      <div class="navigation-controls">
        <div class="connection-row">
          <label>连接<select aria-label="连接" :value="connectionId" @change="chooseConnection(($event.target as HTMLSelectElement).value)">
            <option value="">选择数据库连接</option>
            <option v-for="item in connections" :key="item.id" :value="item.id">{{ item.name }} · {{ names[item.engine] }}</option>
          </select></label>
          <div v-if="connection" class="actions connection-actions">
            <button type="button" class="quiet connection-icon" aria-label="编辑连接" title="编辑连接" @click="configure(connection)"><svg class="button-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="m14 6 4 4M4 20l4.5-1 10-10a2.8 2.8 0 0 0-4-4l-10 10Z"/></svg></button>
            <button type="button" class="quiet connection-icon" aria-label="测试连接" title="测试连接" @click="test"><svg class="button-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M8 3v5M16 3v5M6 8h12v3a6 6 0 0 1-6 6v4M9 21h6"/></svg></button>
          </div>
        </div>
        <label v-if="availableSchemas.length">数据库 / Schema<select v-model="schema" @change="resetWorkspace(); refreshObjects()">
          <option v-for="item in availableSchemas" :key="item" :value="item">{{ item }}</option>
        </select></label>
        <form v-if="schema" class="search" role="search" @submit.prevent="refreshObjects()">
          <input v-model="search" aria-label="搜索对象" type="search" maxlength="128" placeholder="筛选表和视图" />
          <button type="button" class="quiet search-icon" aria-label="刷新" title="刷新对象列表" @click="refreshCatalog"><svg class="button-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M20 11a8 8 0 0 0-14-5L3 9M3 4v5h5M4 13a8 8 0 0 0 14 5l3-3M21 20v-5h-5"/></svg></button>
        </form>
      </div>
      <div v-if="schema" class="search-feedback" aria-hidden="true">{{ searchWaiting ? '输入结束后自动筛选' : showSearchLoading ? '正在更新对象列表…' : '' }}</div>
      <p class="visually-hidden" role="status" aria-atomic="true">{{ searchAnnouncement }}</p>
      <ObjectList v-if="schema && active" :objects="objects" :selected="structure?.name" :busy="browsing"
        :more="more" @select="selectObject" @next="refreshObjects(true)" />
    </aside>
    <section class="workbench" aria-label="SQL 工作台">
      <div class="pane-heading editor-bar">
        <div class="tabs">
          <button :class="{ active: tab === 'sql' }" @click="tab = 'sql'">SQL 编辑器</button>
          <button v-if="structure" :class="{ active: tab === 'structure' }" @click="tab = 'structure'">{{ structure.name }}</button>
        </div>
        <button v-if="item.busy && !submitting" class="quiet danger" @click="cancel">取消查询</button>
        <button v-if="tab === 'sql'" class="primary execute-button" :disabled="!schema || !sql.trim() || item.busy" @click="execute()"><svg v-if="!item.busy" class="button-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="m8 5 11 7-11 7Z"/></svg>{{ item.busy ? '执行中…' : '执行 SQL' }}<kbd v-if="!item.busy">⌘/Ctrl ↵</kbd></button>
      </div>
      <div v-show="tab === 'sql'" class="query-area">
        <SqlEditor v-if="mountedEditor" v-model="sql" :item="item" :connection="connection" :schemas="availableSchemas" :objects="objects" :active="active" @execute="execute()" />
        <QueryResult v-if="active" :result="result" :schema="schema" :evicted="item.evicted" />
      </div>
      <div v-if="active && tab === 'structure' && structure" class="structure">
        <h2>{{ structure.schema }}.{{ structure.name }}</h2>
        <div class="table-scroll" tabindex="0" role="region" aria-label="对象字段"><table><caption class="visually-hidden">对象字段</caption><thead><tr><th scope="col">列</th><th scope="col">类型</th><th scope="col">允许空值</th><th scope="col">默认值</th></tr></thead>
          <tbody><tr v-for="column in structure.columns" :key="column.name"><td>{{ column.name }}</td><td>{{ column.type }}</td><td>{{ column.nullable ? '是' : '否' }}</td><td>{{ column.defaultValue }}</td></tr></tbody></table></div>
        <h3>约束</h3><ul v-if="structure.constraints.length"><li v-for="entry in structure.constraints" :key="entry.name">{{ entry.name }} · {{ entry.kind }} {{ entry.definition }}</li></ul><p v-else class="empty">无约束</p>
        <button v-if="!structure.ddl" class="quiet structure-action" @click="selectObject(structure, true)">查看索引和完整 DDL</button>
        <template v-else>
        <h3>索引</h3><ul v-if="structure.indexes.length"><li v-for="entry in structure.indexes" :key="entry.name">{{ entry.name }} · {{ entry.definition }}</li></ul><p v-else class="empty">无索引</p>
        <h3>{{ structure.reconstructed ? '重建的 DDL' : 'DDL' }}</h3><pre>{{ structure.ddl }}</pre>
        </template>
      </div>
    </section>
    <SqlChat :item="item" :key="workspace" :connection="connection" :schema="schema" :sql="sql" @use-sql="useSql" />
  </main>

  <dialog ref="modal" :aria-labelledby="'connection-title-' + item.id" @close="form.password = ''">
    <form class="connection-form" @submit.prevent="save">
      <div class="dialog-heading"><h2 :id="'connection-title-' + item.id">{{ editing ? '编辑连接' : '新建连接' }}</h2><button type="button" class="quiet dialog-close" aria-label="关闭连接设置" @click="modal?.close()">×</button></div>
      <p v-if="item.failed" class="dialog-error" role="alert">{{ item.notice }}</p>
      <label>连接名称<input v-model="form.name" autofocus maxlength="100" required /></label>
      <label>数据库类型<select v-model="form.engine" @change="changeEngine"><option v-for="(name, engine) in names" :key="engine" :value="engine">{{ name }}</option></select></label>
      <label>主机<input v-model="form.host" required maxlength="255" placeholder="例如 db.example.com" /></label>
      <label>端口<input v-model.number="form.port" type="number" min="1" max="65535" required /></label>
      <label>{{ form.engine === 'dm8' ? '默认 Schema' : '数据库名称' }}<input v-model="form.database" :required="form.engine !== 'dm8'" maxlength="128" /></label>
      <label>数据库用户<input v-model="form.user" required maxlength="128" autocomplete="off" /></label>
      <label class="wide">数据库密码<input v-model="form.password" type="password" maxlength="4096" autocomplete="new-password" :placeholder="editing?.hasPassword ? '留空保留当前密码' : ''" :disabled="clearPassword" /></label>
      <label v-if="editing?.hasPassword" class="check wide"><input v-model="clearPassword" type="checkbox" />清除保存的密码</label>
      <label v-if="form.engine !== 'dm8'" class="check wide"><input v-model="form.tls" type="checkbox" />使用 TLS 并验证证书</label>
      <label class="check wide"><input v-model="form.aiEnabled" type="checkbox" />启用 AI，允许发送提问、草稿和相关表结构给 DeepSeek</label>
      <div class="dialog-actions"><button v-if="editing" class="danger quiet" type="button" @click="removeConnection">删除连接</button><button class="primary" :disabled="saving">{{ saving ? '保存中…' : '保存连接' }}</button></div>
    </form>
  </dialog>
  <dialog ref="confirmation" :aria-labelledby="'confirmation-title-' + item.id" @close="pending = undefined">
    <div v-if="pending" class="confirm-body">
      <h2 :id="'confirmation-title-' + item.id">确认执行 {{ pending.operation }}</h2><p class="confirmation-target">{{ pending.target }}</p>
      <p>数据库将自动提交此语句。请核对目标和 SQL。</p><pre>{{ pending.sql }}</pre>
      <div class="dialog-actions"><button class="quiet" autofocus @click="confirmation?.close()">取消</button><button class="danger primary" @click="execute(true)">确认并执行</button></div>
    </div>
  </dialog>
</template>

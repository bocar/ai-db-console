<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import type { ConnectionSummary } from '../../../packages/contracts/index.js';
import { alertError, api, ApiError, error, resetNotice, status } from './api';
import { useTabs, type Tab } from './workspace/tabs';
import Workspace from './workspace/Workspace.vue';

const connections = ref<ConnectionSummary[]>([]);
const { tabs, active, restore, add, select, remove, initialize, persist, clearRecovery, limitResults } = useTabs(connections);
const editors = computed(() => new Set([...tabs.value].sort((a,b) => b.touched - a.touched).slice(0, 3).map(t => t.id)));
const writing = computed(() => tabs.value.some(t => t.writing));
const desktop = ref(false);
const loginPassword = ref('');
let timer: ReturnType<typeof setTimeout>;
watch(() => [restore.value, active.value, ...tabs.value.map(t => [t.title, t.connectionId, t.targetId, t.database, t.schema, t.sql])], () => {
  clearTimeout(timer);
  timer = setTimeout(persist, 300);
});
window.addEventListener('beforeunload', e => {
  persist();
  if (writing.value) { e.preventDefault(); e.returnValue = true; }
});
const editing = ref<Tab>();
const newTitle = ref('');
const renameDialog = ref<HTMLDialogElement>();
function rename(tab: Tab) {
  editing.value = tab;
  newTitle.value = tab.title;
  renameDialog.value?.showModal();
}
watch(active, async () => {
  await nextTick();
  document.querySelector('.sheet.current')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});

async function load() {
  const session = await api<{ desktop: boolean }>('/session');
  desktop.value = session.desktop;
  connections.value = await api<ConnectionSummary[]>('/connections');
  status.value = 'ready';
  initialize();
}

onMounted(async () => {
  try { await load(); }
  catch (reason) {
    status.value = 'login';
    if (!(reason instanceof ApiError && reason.status === 401)) alertError(reason);
  }
});

async function login() {
  resetNotice();
  try { await api('/login', 'POST', { password: loginPassword.value }); loginPassword.value = ''; await load(); }
  catch (reason) { alertError(reason); }
}

async function logout() {
  try {
    await api('/logout', 'POST');
    persist();
    tabs.value = [];
    connections.value = [];
    status.value = 'login';
  } catch (reason) { alertError(reason); }
}

</script>

<template>
  <header class="topbar">
    <div class="brand"><span class="brand-mark" aria-hidden="true">▤</span><span>AI DB Console</span></div>
    <div v-if="status === 'ready'" class="actions">
      <label class="restore"><input type="checkbox" v-model="restore" @change="persist" />恢复标签页</label>
      <button class="quiet" @click="clearRecovery()">清除恢复记录</button>
    </div>
    <button :disabled="writing" v-if="status === 'ready' && !desktop"  class="quiet" @click="logout">退出登录</button>
  </header>
  <div v-if="error" class="notification" :class="{ error }" role="status">{{ error }}</div>
  <main v-if="status !== 'ready'" class="signin">
    <form v-if="status === 'login'" @submit.prevent="login">
      <h1>登录工作台</h1>
      <label>管理员密码<input v-model="loginPassword" type="password" autocomplete="current-password" required /></label>
      <button class="primary">登录</button>
    </form>
    <p v-else>正在打开工作台…</p>
  </main>
  <template v-else>
    <dialog ref="renameDialog">
      <form method="dialog" @submit="editing && newTitle.trim() && (editing.title = newTitle.trim())">
        <label>标签页名称<input v-model="newTitle" autofocus maxlength="48" required /></label>
        <div class="dialog-actions"><button type="button" class="quiet" @click="renameDialog?.close()">取消</button><button class="primary">确定</button></div>
      </form>
    </dialog>
    <nav class="work-tabs"  aria-label="工作标签页">
      <button class="quiet add-tab" :disabled="tabs.length >= 30" aria-label="新建标签页" @click="add()">＋</button>
      <div class="strip">
        <div v-for="t in tabs" :key="t.id" class="sheet" :class="{current: t.id === active}">
          <button class="quiet title" :title="t.title" @click="select(t)" @dblclick="rename(t)">{{ t.title }}{{ t.writing ? ' · 提交中' : t.busy ? ' · 执行中' : '' }}</button>
          <button class="quiet" :aria-label="'关闭 ' + t.title" @click="remove(t)">×</button>
        </div>
      </div>
    </nav>
    <div v-for="t in tabs" v-show="t.id === active" :key="t.id" class="work-page">
      <Workspace v-model:connections="connections" :item="t" :active="t.id === active"
        :mounted-editor="editors.has(t.id)" :record="limitResults" />
    </div>
  </template>
</template>

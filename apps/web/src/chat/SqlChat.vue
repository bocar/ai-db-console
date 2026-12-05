<script setup lang="ts">
import { onUnmounted, ref } from 'vue';
import type { ChatReply, ConnectionSummary } from '../../../../packages/contracts/index.js';
import { notice, type Tab } from '../workspace/tabs';
import { api, ApiError, path } from '../api';

const props = defineProps<{ item: Tab; connection?: ConnectionSummary; schema: string; sql: string }>();
const emit = defineEmits<{ useSql: [value: string] }>();
const messages = ref<{ role: 'user' | 'assistant'; text: string; sql?: string }[]>([]);
const conversationId = ref<string>();
const prompt = ref('');
const thinking = ref(false);
let disposed = false;
const controller = new AbortController();
onUnmounted(() => { disposed = true; controller.abort(); });

async function send() {
  if (!props.connection?.aiEnabled || !props.schema || !prompt.value.trim() || thinking.value) return;
  const text = prompt.value.trim();
  const selection = { id: props.connection.id, schema: props.schema, draft: props.sql, conversationId: conversationId.value };
  notice(props.item);
  messages.value.push({ role: 'user', text });
  prompt.value = '';
  thinking.value = true;
  try {
    const response = await api<ChatReply>(`${path(selection.id)}/chat`, 'POST', { ...selection, prompt: text }, props.connection.revision, controller.signal);
    if (disposed) return;
    conversationId.value = response.conversationId;
    messages.value.push({ role: 'assistant', text: response.message, sql: response.sql ?? undefined });
  } catch (reason) {
    if (!disposed) {
      if (reason instanceof ApiError && reason.status === 409) conversationId.value = undefined;
      prompt.value = text;
      messages.value.pop();
      notice(props.item, reason instanceof Error ? reason.message : '生成失败', true);
    }
  } finally { thinking.value = false; }
}
</script>

<template>
  <aside class="assistant" aria-label="SQL 对话">
    <div class="pane-heading assistant-heading"><div class="assistant-title"><span class="assistant-mark"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8Z"/></svg></span><div><h2>AI SQL 助手</h2><p>{{ connection?.aiEnabled ? `基于 ${schema || '当前连接'} 的结构生成草稿` : '按连接控制 AI 数据范围' }}</p></div></div><button class="quiet" :disabled="thinking || !messages.length" @click="messages = []; conversationId = undefined">新对话</button></div>
    <div class="messages" aria-live="polite">
      <p v-if="!connection?.aiEnabled" class="empty">在连接设置中启用 AI 后，可以根据表结构生成 SQL。</p>
      <p v-else-if="!messages.length" class="empty">描述你想查询或修改的数据。可以继续对话来调整 SQL。</p>
      <article v-for="(message, i) in messages" :key="i" :class="message.role"><p>{{ message.text }}</p>
        <template v-if="message.sql"><pre>{{ message.sql }}</pre><button class="quiet use-draft" @click="emit('useSql', message.sql)">将草稿载入编辑器</button></template>
      </article>
      <p v-if="thinking" class="empty thinking">正在生成 SQL…</p>
    </div>
    <form class="compose" @submit.prevent="send">
      <textarea v-model="prompt" aria-label="自然语言描述" :disabled="!connection?.aiEnabled || !schema" maxlength="8000" rows="3" placeholder="描述要查询或修改的数据" />
      <div class="compose-actions"><span>不发送查询结果或样本数据</span><button class="primary send-button" :disabled="!connection?.aiEnabled || !schema || !prompt.trim() || thinking"><svg class="button-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="m4 4 17 8-17 8 3-8Z"/><path d="M7 12h14"/></svg>发送</button></div>
    </form>
  </aside>
</template>

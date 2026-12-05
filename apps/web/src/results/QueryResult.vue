<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { SqlOutcome } from '../../../../packages/contracts/index.js';
const props = defineProps<{ result?: Extract<SqlOutcome, { status: 'ok' }>; schema: string; evicted: boolean }>();
// Bound the DOM for very wide result sets without discarding any returned rows.
const page = ref(0);
const pageSize = computed(() => Math.max(1, Math.floor(4000 / Math.max(1, props.result?.columns.length ?? 1))));
const pages = computed(() => Math.ceil((props.result?.rows.length ?? 0) / pageSize.value));
const rows = computed(() => props.result?.rows.slice(page.value * pageSize.value, (page.value + 1) * pageSize.value));
watch(() => props.result, () => { page.value = 0; });
const display = (value: unknown) => value == null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value);
</script>
<template>
  <section class="result" aria-label="执行结果">
    <div class="result-heading"><h2>查询结果</h2><span v-if="result" class="result-meta"><span class="status-dot" aria-hidden="true"></span>{{ result.affected === null ? `${result.rows.length} 行` : `影响 ${result.affected} 行` }}{{ result.truncated ? '（已截断）' : '' }}</span></div>
    <div v-if="pages > 1" class="actions result-pages">
      <button class="quiet" :disabled="!page" @click="page--">上一页</button>
      <span>{{ page + 1 }} / {{ pages }}</span>
      <button class="quiet" :disabled="page + 1 >= pages" @click="page++">下一页</button>
    </div>
    <p v-if="evicted" class="empty">结果已回收，请重新执行查询。</p>
    <p v-else-if="!result" class="empty">{{ schema ? '编写 SQL 或从对话载入草稿后执行。' : '请选择一个连接和 Schema。' }}</p>
    <p v-else-if="result.operation !== 'SELECT' && !result.columns.length" class="empty">语句执行成功。</p>
    <div v-if="result?.columns.length" class="table-scroll" tabindex="0" role="region" aria-label="SQL 执行结果"><table><caption class="visually-hidden">SQL 执行结果</caption><thead><tr><th v-for="(col, i) in result.columns" :key="i" scope="col">{{ col }}</th></tr></thead>
      <tbody><tr v-for="(row, rowIndex) in rows" :key="rowIndex"><td v-for="(cell, i) in row" :key="i">{{ display(cell) }}</td></tr></tbody></table></div>
  </section>
</template>

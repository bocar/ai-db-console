<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { DbObject } from '../../../../packages/contracts/index.js';
const props = defineProps<{ objects: DbObject[]; selected?: string; busy: boolean; more: boolean }>();
const emit = defineEmits<{ select: [item: DbObject]; next: [] }>();
const host = ref<HTMLElement>();
const scroll = ref(0);
const height = 34;
const start = computed(() => Math.max(0, Math.floor(scroll.value / height) - 6));
const visible = computed(() => props.objects.slice(start.value, start.value + 80));
function move() {
  const el = host.value!;
  scroll.value = el.scrollTop;
  if (props.more && !props.busy && el.scrollHeight - el.clientHeight - el.scrollTop < 300) emit('next');
}
watch(() => props.objects, () => { scroll.value = 0; if (host.value) host.value.scrollTop = 0; });
</script>
<template>
  <div class="object-list" ref="host" @scroll="move">
    <p v-if="!busy && !objects.length" class="empty">没有匹配的表或视图。</p>
    <div :style="{height: objects.length * height + 'px', position: 'relative'}">
      <div :style="{position: 'absolute', width: '100%', top: start * height + 'px'}">
        <button v-for="item in visible" :key="item.name" :style="{height: height+'px'}" :class="{ chosen: selected === item.name }" @click="emit('select', item)">
          <span class="object-icon">{{ item.kind === 'view' ? '◫' : '⊞' }}</span><span>{{ item.name }}</span>
        </button>
      </div>
    </div>
    <p v-if="busy" class="empty">加载对象…</p>
    <button v-else-if="more" @click="emit('next')">加载更多</button>
  </div>
</template>

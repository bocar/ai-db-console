<script setup lang="ts">
import 'monaco-editor/esm/vs/editor/contrib/suggest/browser/suggestController.js';
import type { ConnectionSummary, DbObject } from '../../../../packages/contracts/index.js';
import type { Tab } from '../workspace/tabs';
import { provide } from './completion/provider';
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { editor, KeyCode, KeyMod } from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution.js';
import Worker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker';

const props = defineProps<{ connection?: ConnectionSummary; schemas: string[]; objects: DbObject[]; item: Tab; active: boolean }>();
let dispose: (() => void) | undefined;
const value = defineModel<string>({ required: true });
const emit = defineEmits<{ execute: [] }>();
const host = ref<HTMLElement>();
let instance: editor.IStandaloneCodeEditor | undefined;

onMounted(() => {
  self.MonacoEnvironment = { getWorker: () => new Worker() };
  editor.defineTheme('workbench', { base: 'vs', inherit: true, rules: [], colors: {
    'editor.background': '#ffffff', 'editorLineNumber.foreground': '#a2adbf', 'editorLineNumber.activeForeground': '#315ed8',
    'editor.lineHighlightBackground': '#f2f5fa', 'editor.selectionBackground': '#dfe8ff', 'editorCursor.foreground': '#315ed8',
  } });
  instance = editor.create(host.value!, { value: value.value, language: 'sql', theme: 'workbench', automaticLayout: true,
    quickSuggestions: { other: true, comments: false, strings: false }, quickSuggestionsDelay: 12,
    wordBasedSuggestions: 'off', suggestOnTriggerCharacters: true,
    minimap: { enabled: false }, scrollBeyondLastLine: false, padding: { top: 18 }, fontSize: 14,
    ariaLabel: 'SQL 编辑器', fontFamily: 'SFMono-Regular, Consolas, monospace' });
  dispose = provide(instance.getModel()!, props);
  if (props.item.view) {
    const view = props.item.view;
    instance.setPosition({ lineNumber: view.lineNumber, column: view.column });
    instance.setScrollPosition(view);
  }
  instance.addCommand(KeyMod.WinCtrl | KeyCode.Space, () => instance?.trigger('keyboard', 'editor.action.triggerSuggest', {}));
  instance.onDidChangeModelContent(() => { value.value = instance!.getValue(); });
  instance.addCommand(KeyMod.CtrlCmd | KeyCode.Enter, () => emit('execute'));
});
watch(() => [props.connection?.revision, props.item.schema, props.item.completionEpoch], () => {
  const model = instance?.getModel();
  if (!model) return;
  dispose?.();
  instance?.trigger('keyboard', 'hideSuggestWidget', {});
  dispose = provide(model, props);
});
watch(value, (text) => { if (instance && instance.getValue() !== text) instance.setValue(text); });
watch(() => props.active, active => { if (active) instance?.layout(); }, { flush: 'post' });
onUnmounted(() => {
  const position = instance?.getPosition();
  if (instance && position) props.item.view = { ...position, scrollLeft: instance.getScrollLeft(), scrollTop: instance.getScrollTop() };
  dispose?.();
  const model = instance?.getModel();
  instance?.dispose();
  model?.dispose();
});
</script>

<template><div ref="host" class="monaco-host" /></template>

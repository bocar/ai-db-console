import { languages, type editor } from 'monaco-editor/esm/vs/editor/editor.api.js';
import type { ConnectionSummary, DbObject, DbStructure } from '../../../../../packages/contracts/index.js';
import { api, path } from '../../api';
import { context, quoteName } from './context';

type Input = { connection?: ConnectionSummary; schemas: string[]; objects: DbObject[]; active: boolean;
  item: { schema: string; completionEpoch: number } };
type Option = { name: string; detail: string; kind: languages.CompletionItemKind; owner?: string };
const kind = languages.CompletionItemKind;

export function provide(model: editor.ITextModel, props: Input) {
  const cache = new Map<string, { expires: number; choices: Option[] }>();
  let request: AbortController | undefined;
  let generation = '';
  const registration = languages.registerCompletionItemProvider('sql', {
    triggerCharacters: ['.'],
    async provideCompletionItems(current, pos, _trigger, token) {
      const { connection, item, active, schemas } = props;
      if (current !== model || !active || !connection || !item.schema) return;
      const { revision, engine, id } = connection;
      const schema = item.schema;
      const epoch = item.completionEpoch;
      const version = model.getVersionId();
      const input = context(model.getValue(), model.getOffsetAt(pos), engine, schema);
      if (!input) return;
      const key = JSON.stringify([revision, schema, item.completionEpoch]);
      if (key !== generation) { generation = key; cache.clear(); }
      request?.abort();
      const controller = request = new AbortController();
      const subscription = token.onCancellationRequested(() => controller.abort());
      const { prefix, qualifier, sources, replace, table } = input;
      const term = prefix.toLowerCase();
      const quote = (s: string) => quoteName(s, engine);
      const match = (s: string) => s.toLowerCase().includes(term);
      const list: Option[] = [];
      const get = async (url: string, load: () => Promise<Option[]>) => {
        const cached = cache.get(url);
        if (cached && cached.expires > Date.now()) return cached.choices;
        controller.signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 90));
        controller.signal.throwIfAborted();
        const choices = await load();
        controller.signal.throwIfAborted();
        if (epoch !== props.item.completionEpoch || revision !== props.connection?.revision ||
            schema !== props.item.schema) return [];
        if (cache.size >= 32) cache.delete(cache.keys().next().value!);
        cache.set(url, { expires: Date.now() + 60_000, choices });
        return choices;
      };
      try {
        if (table || (qualifier && schemas.includes(qualifier) && !sources.some(s => s.alias === qualifier && s.name !== qualifier))) {
          if (!qualifier) for (const name of schemas) list.push({ name, detail: 'Schema', kind: kind.Module });
          const owner = qualifier || schema;
          if (!schemas.includes(owner)) return;
          const local = owner === schema ? props.objects.filter(o => match(o.name)) : [];
          const option = (o: DbObject): Option => ({ name: o.name, detail: owner + (o.kind === 'view' ? ' · 视图' : ' · 表'), kind: kind.Class });
          list.push(...local.map(option));
          if (local.length < 10 && (term || !local.length)) {
            const url = path(id) + '/objects?' + new URLSearchParams({ schema: owner, search: prefix });
            const remote = await get(url, async () => (await api<DbObject[]>(url, 'GET', undefined, revision, controller.signal)).map(option));
            const seen = new Set(local.map(o => o.name));
            list.push(...remote.filter(o => !seen.has(o.name)));
          }
        } else {
          const relevant = sources.filter(s => schemas.includes(s.schema) &&
            (!qualifier || s.alias === qualifier || s.name === qualifier)).slice(0, 12);
          const groups = await Promise.allSettled(relevant.map(async source => {
            const url = path(id) + '/structure?' + new URLSearchParams({ schema: source.schema, name: source.name, detail: 'basic' });
            const fields = await get(url, async () => {
              const data = await api<DbStructure>(url, 'GET', undefined, revision, controller.signal);
              return data.columns.map(c => ({ name: c.name, detail: [c.type, c.comment].filter(Boolean).join(' · '), kind: kind.Field }));
            });
            return fields.map(f => ({ ...f, owner: source.alias, detail: source.name + ' · ' + f.detail }));
          }));
          for (const group of groups) if (group.status === 'fulfilled') list.push(...group.value);
        }
        if (controller.signal.aborted || token.isCancellationRequested || !props.active || props.connection?.revision !== revision ||
            props.item.schema !== schema || epoch !== props.item.completionEpoch || model.isDisposed() || model.getVersionId() !== version) return;
        const counts = new Map<string, number>();
        for (const option of list) counts.set(option.name, (counts.get(option.name) ?? 0) + 1);
        const range = { startLineNumber: pos.lineNumber, endLineNumber: pos.lineNumber,
          startColumn: Math.max(1, pos.column - replace), endColumn: pos.column };
        return { incomplete: table, suggestions: list.map(o => {
          const duplicate = !qualifier && o.owner && counts.get(o.name)! > 1;
          const label = duplicate ? o.owner + '.' + o.name : o.name;
          return { label, detail: o.detail, kind: o.kind, filterText: o.name, range,
            sortText: (o.name.toLowerCase().startsWith(term) ? '0' : '1') + label,
            insertText: (duplicate ? quote(o.owner!) + '.' : '') + quote(o.name) };
        }) };
      } catch { return; }
      finally { subscription.dispose(); }
    },
  });
  return () => { request?.abort(); registration.dispose(); cache.clear(); };
}

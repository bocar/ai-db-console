import type { Engine } from '../../../../../packages/contracts/index.js';

type Token = { text: string; start: number; end: number; quoted: boolean };
export type Source = { schema: string; name: string; alias: string };
export type Context = { prefix: string; replace: number; qualifier?: string; table: boolean; sources: Source[] };
const clauses = new Set('select from join left right inner outer cross full where on as using group by order having union limit offset set values returning into insert delete update natural and or asc desc'.split(' '));
const reserved = new Set([...clauses, ...'user table index key primary unique default constraint foreign references view column schema database case when then end null true false distinct all with is in like between exists check create drop alter window rank row rows value current_date current_time current_timestamp'.split(' ')]);
const identifier = /^[\p{L}_][\p{L}\p{N}_$]*$/u;

function unquotedName(name: string, engine: Engine): string {
  if (engine === 'dm8') return name.toUpperCase();
  if (engine === 'postgresql') return name.toLowerCase();
  return name;
}

export function quoteName(name: string, engine: Engine): string {
  const mysql = engine === 'mysql' || engine === 'tidb';
  const marker = mysql ? '`' : '"';
  if (identifier.test(name) && name === unquotedName(name, engine) && !reserved.has(name.toLowerCase())) return name;
  return marker + name.replaceAll(marker, marker + marker) + marker;
}

function tokenize(sql: string, cursor: number, engine: Engine): Token[] | undefined {
  const tokens: Token[] = [];
  const mysql = engine === 'mysql' || engine === 'tidb';
  const word = /[\p{L}\p{N}_$]+/uy;
  for (let i = 0; i < sql.length;) {
    const start = i;
    const ch = sql[i++];
    if (/\s/.test(ch)) continue;
    if (ch === ';') {
      if (start >= cursor) break;
      tokens.length = 0;
      continue;
    }
    if ((ch === '-' && sql[i] === '-') || (mysql && ch === '#')) {
      const end = sql.indexOf('\n', i);
      if (cursor > start && (end < 0 || cursor <= end)) return;
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    const dollar = engine === 'postgresql' && ch === '$' && /^\$(?:[a-z_]\w*)?\$/i.exec(sql.slice(start))?.[0];
    if ((ch === '/' && sql[i] === '*') || dollar) {
      const marker = dollar || '*/';
      const end = sql.indexOf(marker, start + marker.length);
      i = end < 0 ? sql.length : end + marker.length;
      if (cursor > start && (cursor < i || (end < 0 && cursor === i))) return;
      continue;
    }
    if (ch === "'" || ch === '"' || (mysql && ch === '`')) {
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '\\' && mysql) { i += 2; continue; }
        if (sql[i++] !== ch) continue;
        if (sql[i] === ch) i++;
        else { closed = true; break; }
      }
      if (ch === "'" || (mysql && ch === '"')) {
        if (cursor > start && (cursor < i || (!closed && cursor === i))) return;
        continue;
      }
      tokens.push({ text: sql.slice(start+1, closed ? i-1 : i).replaceAll(ch+ch, ch), start, end: i, quoted: true });
      continue;
    }
    word.lastIndex = start;
    const text = word.exec(sql)?.[0] ?? ch;
    i = start + text.length;
    tokens.push({ text, start, end: i, quoted: false });
  }
  return tokens;
}

export function context(sql: string, cursor: number, engine: Engine, schema: string): Context | undefined {
  const tokens = tokenize(sql, cursor, engine);
  if (!tokens) return;
  const canonical = (token: Token) => token.quoted ? token.text : unquotedName(token.text, engine);
  const isName = (t?: Token) => !!t && (t.quoted || (identifier.test(t.text) && !clauses.has(t.text.toLowerCase())));
  const before = tokens.filter(t => t.start < cursor);
  const last = before.at(-1);
  let prefix = '', replace = 0;
  if (last && last.end >= cursor && (last.quoted || identifier.test(last.text))) {
    before.pop();
    replace = cursor - last.start;
    prefix = sql.slice(last.start + Number(last.quoted), cursor);
  }
  const dotted = before.at(-1)?.text === '.' && before.length >= 2;
  const qualifier = dotted ? canonical(before.at(-2)!) : undefined;
  const operator = before.at(dotted ? -3 : -1)?.text.toLowerCase();
  const table = ['from','join','update','into','table'].includes(operator ?? '');
  const sources: Source[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.text === '(') depth++;
    if (token.text === ')') depth--;
    if (depth || token.quoted || !['from','join','update','into'].includes(token.text.toLowerCase())) continue;
    if (!isName(tokens[i+1])) continue;
    let name = canonical(tokens[++i]);
    let owner = schema;
    if (tokens[i+1]?.text === '.' && isName(tokens[i+2])) {
      owner = name;
      name = canonical(tokens[i+2]);
      i += 2;
    }
    if (tokens[i+1]?.text.toLowerCase() === 'as') i++;
    const alias = isName(tokens[i+1]) ? canonical(tokens[++i]) : name;
    sources.push({ name, schema: owner, alias });
  }
  if (!table && qualifier && !sources.some(t => t.alias === qualifier || t.name === qualifier)) {
    sources.push({ schema, name: qualifier, alias: qualifier });
  }
  return { table, qualifier, sources, prefix, replace };
}

import type { Engine, SqlOperation } from '../../../../../packages/contracts/index.js';
import { RequestError } from '../../connections/store.js';

export function mysqlLike(engine: Engine) {
  return engine === 'mysql' || engine === 'tidb';
}

const keyKinds = new Set(['PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE', 'p', 'f', 'u', 'P', 'R', 'U']);
export function isKeyConstraint(kind: string) {
  return keyKinds.has(kind);
}

const invalid = () => new RequestError(400, '请输入一条查询、INSERT、UPDATE、DELETE 或 CREATE TABLE 语句');
const operations = new Set<string>(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);

function scan(sql: string, engine: Engine, mysqlEscapes: boolean) {
  const mysql = mysqlLike(engine);
  const tokens: { word: string; depth: number }[] = [];
  let depth = 0;
  let ended = false;
  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
    const tail = sql.slice(i);
    if (/\s/.test(ch)) { i++; continue; }
    if ((!mysql && tail.startsWith('--')) || (mysql && /^--(?:\s|$)|^#/.test(tail))) {
      const end = tail.search(/[\r\n]/);
      i += end === -1 ? tail.length : end;
      continue;
    }
    if (tail.startsWith('/*')) {
      if (tail.startsWith('/*!') || tail.startsWith('/*M!') || tail.startsWith('/*+')) throw invalid();
      let nesting = 1;
      i += 2;
      while (i < sql.length && nesting) {
        if (engine === 'postgresql' && sql.startsWith('/*', i)) { nesting++; i += 2; }
        else if (sql.startsWith('*/', i)) { nesting--; i += 2; }
        else i++;
      }
      if (nesting) throw invalid();
      continue;
    }
    if (ended) throw invalid();
    if (ch === ';') { if (depth) throw invalid(); ended = true; i++; continue; }
    if (ch === '(' || ch === ')') {
      depth += ch === '(' ? 1 : -1;
      if (depth < 0) throw invalid();
      i++;
      continue;
    }
    const dollar = engine === 'postgresql' && /^\$(?:[a-zA-Z_][\w]*)?\$/.exec(tail);
    if (dollar) {
      const end = sql.indexOf(dollar[0], i + dollar[0].length);
      if (end < 0) throw invalid();
      i = end + dollar[0].length;
      continue;
    }
    if (ch === "'" || ch === '"' || (mysql && ch === '`')) {
      const escapes = (mysql && mysqlEscapes && ch !== '`') || (engine === 'postgresql' && ch === "'" && /(?:^|[^\w$])e$/i.test(sql.slice(0, i)));
      let closed = false;
      for (i++; i < sql.length; i++) {
        if (escapes && sql[i] === '\\') { i++; continue; }
        if (sql[i] !== ch) continue;
        if (sql[i + 1] === ch) { i++; continue; }
        closed = true;
        i++;
        break;
      }
      if (!closed) throw invalid();
      continue;
    }
    const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(tail)?.[0];
    if (word) { tokens.push({ word: word.toUpperCase(), depth }); i += word.length; }
    else i++;
  }
  if (depth || !tokens.length) throw invalid();
  return tokens;
}

export function classify(sql: string, engine: Engine): SqlOperation {
  const tokens = scan(sql, engine, false);
  if (mysqlLike(engine) && JSON.stringify(tokens) !== JSON.stringify(scan(sql, engine, true))) throw invalid();
  const top = tokens.filter((token) => token.depth === 0).map((token) => token.word);
  if (top[0] === 'CREATE' && top[1] === 'TABLE') return 'CREATE TABLE';
  const operation = top[0] === 'WITH' ? top.slice(1).find((word) => operations.has(word)) : top[0];
  if (!operation || !operations.has(operation)) throw invalid();
  if (operation === 'SELECT' && tokens.some(({ word }) => ['INTO', 'UPDATE', 'DELETE', 'INSERT', 'LOCK'].includes(word))) throw invalid();
  return operation as SqlOperation;
}

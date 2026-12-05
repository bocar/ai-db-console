import assert from 'node:assert/strict';

const origin = 'http://127.0.0.1:44114/api';
const { AI_DB_ADMIN_PASSWORD, PGPASSWORD } = process.env;
if (!AI_DB_ADMIN_PASSWORD || !PGPASSWORD) throw Error('Set AI_DB_ADMIN_PASSWORD and PGPASSWORD for the isolated benchmark containers.');
const headers = {};
async function request(path, method = 'GET', body) {
  const response = await fetch(origin + path, { method, headers: body ? { ...headers, 'content-type': 'application/json' } : headers, body: JSON.stringify(body), redirect: 'error' });
  if (!response.ok) throw Error(path + ' HTTP ' + response.status);
  if (path === '/login') headers.cookie = response.headers.get('set-cookie').split(';')[0];
  if (response.status !== 204) return response.json();
}
assert.equal((await fetch(origin + '/%63onnections')).status, 401);
await request('/login', 'POST', { password: AI_DB_ADMIN_PASSWORD });
const connection = await request('/connections', 'POST', {
  name: 'HTTP benchmark', engine: 'postgresql', host: 'host.docker.internal', port: 44110, database: 'postgres',
  user: 'postgres', password: PGPASSWORD, tls: false, aiEnabled: false,
});
const path = '/connections/' + connection.id;
headers['x-connection-version'] = connection.revision;
try {
  await request(path + '/test', 'POST', {});
  for (const [url, check] of [
    ['/structure?schema=bench&name=t_user', data => data.columns.length === 4],
    ['/objects?schema=bench&search=item_', data => data.length === 200],
  ]) {
    const samples = [];
    for (let i = 0; i < 220; i++) {
      const start = performance.now();
      const data = await request(path + url);
      const elapsed = performance.now() - start;
      assert.ok(check(data));
      if (!i) console.log(url, 'cold', elapsed.toFixed(2));
      if (i >= 20) samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    console.log(url, 'P50/P95/P99', [99, 189, 197].map(index => samples[index].toFixed(2)));
  }
  const result = await request(path + '/execute', 'POST', { revision: connection.revision, schema: 'bench', sql: 'SELECT 1' });
  assert.equal(Number(result.rows[0][0]), 1);
} finally {
  await request(path, 'DELETE');
  await request('/logout', 'POST', {});
}

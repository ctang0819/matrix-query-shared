import test from 'node:test';
import assert from 'node:assert/strict';
import { MatrixClient } from '../scripts/matrix-client.mjs';

function clientFor(payload, status = 200) {
  return new MatrixClient({ baseUrl: 'https://matrix.example', fetch: async () => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: () => null },
    text: async () => typeof payload === 'string' ? payload : JSON.stringify(payload),
  }) });
}
const targets = [
  ['listEnvironments', [], 'envs'],
  ['listClusters', [], 'dataSource'],
  ['listInstances', [{ envCode: 'test' }], 'dataSource'],
  ['listDatabasesWithSplit', [{ instanceId: 1 }], 'SplitDatabaseInfos'],
  ['listTables', [1, 'db'], 'tables'],
  ['listColumns', [1, 'db', 'tbl'], 'fields'],
];

test('metadata discovery distinguishes valid empty arrays from failures and malformed payloads', async () => {
  for (const [method, args, key] of targets) {
    assert.deepEqual(await clientFor({ success: true, data: { [key]: [] } })[method](...args), []);
    await assert.rejects(clientFor({ success: false, errorMsg: 'denied' })[method](...args), { code: 'MATRIX_REQUEST_FAILED' });
    await assert.rejects(clientFor({ success: true, data: {} })[method](...args), { code: 'INVALID_MATRIX_RESPONSE' });
    await assert.rejects(clientFor('<html>gateway error</html>')[method](...args), { code: 'INVALID_MATRIX_RESPONSE' });
    await assert.rejects(clientFor({ error: 'forbidden' }, 403)[method](...args), { code: 'PERMISSION_DENIED' });
  }
});

test('SQL parsing preserves genuine empty rows and rejects malformed or missing results', async () => {
  const args = { envCode: 'test', instanceId: 1, dbCode: 'db', sqlContent: 'select 1' };
  for (const result of ['[]', []]) assert.deepEqual(await clientFor({ success: true, data: { result } }).queryRows(args), []);
  assert.deepEqual(await clientFor({ success: true, data: { result: '[{"n":0,"v":null}]' } }).queryRows(args), [{ n: 0, v: null }]);
  for (const result of [null, undefined, '', 'broken', '{}', 0]) {
    await assert.rejects(clientFor({ success: true, data: { result } }).queryRows(args), { code: 'INVALID_SQL_RESPONSE' });
  }
  await assert.rejects(clientFor({ success: false, errorMsg: 'denied' }).querySql(args), { code: 'MATRIX_REQUEST_FAILED' });
  const unknownColumn = "java.sql.SQLSyntaxErrorException: Unknown column 'example.bad_field' in 'field list'";
  await assert.rejects(clientFor({ success: false, errorMsg: unknownColumn }).querySql(args), {
    code: 'SQL_UNKNOWN_COLUMN', message: unknownColumn, hint: /inspect_table|describe_table/,
  });
});

test('authentication failure invalidates the identity without replaying a query', async () => {
  let requests = 0, invalidated = 0;
  const client = new MatrixClient({ baseUrl: 'https://matrix.example', onAuthFailure: () => invalidated++, fetch: async () => {
    requests++;
    return { ok: false, status: 401, headers: { get: () => null }, text: async () => '{}' };
  } });
  await assert.rejects(client.queryRows({ sqlContent: 'select 1' }), { code: 'AUTH_EXPIRED' });
  assert.equal(requests, 1);
  assert.equal(invalidated, 1);
});

test('session import cannot silently change the requested endpoint', () => {
  const client = clientFor({});
  assert.throws(() => client.importSession({ baseUrl: 'https://other.example', token: 'x' }), { code: 'SESSION_TARGET_MISMATCH' });
});

test('password mode discovery supplies the same-site login referer for tenant resolution', async () => {
  const client = new MatrixClient({ baseUrl: 'https://matrix.example:4443/', fetch: async (url, { headers }) => {
    assert.equal(url, 'https://matrix.example:4443/apex/sso/password-mode/v2');
    const hasLoginReferer = headers.referer === 'https://matrix.example:4443/login';
    return new Response(JSON.stringify(hasLoginReferer
      ? { success: true, data: { passwordMode: 0 } }
      : { success: false, code: 102012005, message: '租户不存在' }));
  } });
  assert.equal((await client.getPasswordMode()).data.passwordMode, 0);
});

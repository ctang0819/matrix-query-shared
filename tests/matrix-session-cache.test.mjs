import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { authenticationCacheIdentity, createAuthenticationManager, createSessionStore } from '../scripts/matrix-session-cache.mjs';

function harness({ ttl = 60_000 } = {}) {
  const counters = { logins: 0, validations: 0, reads: 0, writes: 0, clients: 0 };
  const disk = new Map();
  let time = 1000, validationError = null;
  const authenticate = createAuthenticationManager({
    now: () => time, validationTtl: () => ttl, sessionTtl: () => 100_000,
    store: {
      async get(key) { counters.reads++; return disk.get(key); },
      async set(key, value) { counters.writes++; disk.set(key, structuredClone(value)); },
    },
    createClient(options) {
      counters.clients++;
      let token;
      return {
        ...options,
        async login() { counters.logins++; await new Promise(resolve => setImmediate(resolve)); token = 'test-session'; },
        async getLoginUserInfo() { counters.validations++; if (validationError) throw validationError; return { success: true }; },
        importSession(s) { token = s.token; },
        exportSession() { return { baseUrl: options.baseUrl, token, proxy: options.proxy, nested: { value: 1 } }; },
      };
    },
  });
  return { authenticate, counters, disk, advance(ms) { time += ms; }, failValidation(error) { validationError = error; } };
}
const account = { baseUrl: 'https://matrix.example', username: 'account', password: 'test-only' };

test('20 concurrent and 20 warm calls share one authentication but return isolated clients', async () => {
  const h = harness();
  const clients = await Promise.all(Array.from({ length: 20 }, () => h.authenticate(account)));
  clients[0].resolveScopedInstance = () => 1;
  for (let i = 0; i < 20; i++) {
    const client = await h.authenticate(account);
    assert.equal(client.resolveScopedInstance, undefined);
  }
  assert.equal(new Set(clients).size, 20);
  assert.equal(h.counters.logins, 1);
  assert.equal(h.counters.validations, 1);
  assert.equal(h.counters.reads, 1);
  assert.equal(h.counters.writes, 1);
});

test('validation expiry performs one shared validation, not repeated logins', async () => {
  const h = harness({ ttl: 50 });
  await h.authenticate(account);
  h.advance(51);
  await Promise.all(Array.from({ length: 10 }, () => h.authenticate(account)));
  assert.equal(h.counters.logins, 1);
  assert.equal(h.counters.validations, 2);
});

test('identity isolates account, password, proxy, profile and endpoint without exposing plaintext', async () => {
  const h = harness();
  const variants = [account, { ...account, username: 'another' }, { ...account, password: 'changed' },
    { ...account, proxy: { host: 'proxy', port: 1080 } }, { ...account, profileId: 'other' }, { ...account, baseUrl: 'https://other.example' }];
  const clients = await Promise.all(variants.map(v => h.authenticate(v)));
  assert.equal(new Set(clients.map(c => c.authCacheIdentity)).size, variants.length);
  assert.equal(h.counters.logins, variants.length);
  assert(clients.every(c => /^[0-9a-f]{64}$/.test(c.authCacheIdentity)));
  assert.equal(authenticationCacheIdentity(account), authenticationCacheIdentity({ ...account, baseUrl: account.baseUrl + '/' }));
  assert.notEqual(authenticationCacheIdentity({ ...account, password: undefined }), clients[0].authCacheIdentity);
});

test('expired authentication is refreshed once on the next call; transient validation errors do not force login', async () => {
  const h = harness({ ttl: 10 });
  const client = await h.authenticate(account);
  client.onAuthFailure();
  await Promise.all(Array.from({ length: 10 }, () => h.authenticate(account)));
  assert.equal(h.counters.logins, 2);
  h.advance(11);
  h.failValidation(Object.assign(new Error('network down'), { code: 'MATRIX_HTTP_ERROR' }));
  await assert.rejects(h.authenticate(account), { code: 'MATRIX_HTTP_ERROR' });
  assert.equal(h.counters.logins, 2);
});

test('missing credentials never pick an arbitrary endpoint session', async () => {
  const h = harness();
  await h.authenticate(account);
  await assert.rejects(h.authenticate({ baseUrl: account.baseUrl }), { code: 'AUTH_REQUIRED' });
});

test('atomic disk session writes serialize concurrent identities and restrict file permissions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'matrix-session-test-'));
  try {
    const file = path.join(dir, 'session.json');
    const store = createSessionStore(file);
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.set(`id-${i}`, { updatedAt: i, session: { token: 'test-only' } })));
    assert.equal(Object.keys(JSON.parse(await readFile(file, 'utf8'))).length, 20);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await store.delete('id-1');
    assert.equal(await store.get('id-1'), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

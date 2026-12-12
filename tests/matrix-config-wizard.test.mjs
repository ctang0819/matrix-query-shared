import test from 'node:test';
import assert from 'node:assert/strict';
import { WIZARD_PRESETS, fixedTargets, definitions, normalizeProfile, mergeWizardSlots } from '../scripts/config-ui-inventory.mjs';

test('wizard presets cover every slot with reachable http(s) endpoints and no secret fields', () => {
  assert.deepEqual(WIZARD_PRESETS.map(p => p.id).sort(), Object.keys(definitions).sort());
  for (const preset of WIZARD_PRESETS) {
    const url = new URL(preset.baseUrl);
    assert(['http:', 'https:'].includes(url.protocol), `${preset.id} endpoint protocol`);
    assert.equal(typeof preset.envCode, 'string');
    assert.ok(!JSON.stringify(preset).match(/password|username/i), 'presets must not carry credential fields');
    assert.ok(preset.features && preset.proxyHint);
  }
});

test('normalizeProfile trims ids, validates endpoints and preserves stored secrets', () => {
  const profile = normalizeProfile({
    id: ' YH ', baseUrl: 'http://matrix.hzyhyy.cn/', envCode: 'yhyy',
    credentials: { username: ' ops ', password: '' },
    proxy: { host: '127.0.0.1', port: '1080' },
  }, { credentials: { username: 'old', password: 'keepme' } });
  assert.equal(profile.baseUrl, 'http://matrix.hzyhyy.cn');
  assert.equal(profile.credentials.password, 'keepme');
  assert.equal(profile.proxy.port, 1080);
  assert.equal(profile.clusterProperty, 'mysql');
  assert.throws(() => normalizeProfile({ id: 'bad id!', baseUrl: 'http://x' }), /Invalid profile id/);
  assert.throws(() => normalizeProfile({ id: 'x', baseUrl: 'ftp://x' }), /HTTP or HTTPS/);
});

test('wizard slots bind only to configured profiles and keep fixed targets', () => {
  const previous = { yh: 'connection-1', hbos: 'hbos', fygs: 'fygs', td: 'td', wz: 'wz', hnxk: 'hnxk', zy: 'zy' };
  const onlyYh = mergeWizardSlots(previous, { 'connection-1': { baseUrl: 'x' } });
  assert.deepEqual(onlyYh, { hbos: 'hbos', fygs: 'fygs', td: 'td', yh: 'connection-1' });
  // fixed targets always self-bind; unconfigured slots are dropped, never borrowed
  for (const slot of ['hbos', 'fygs', 'td']) assert.equal(onlyYh[slot], slot);
  assert.equal(onlyYh.wz, undefined);
  assert.equal(onlyYh.hnxk, undefined);
  const stale = mergeWizardSlots({ yh: 'gone-profile', hbos: 'hbos' }, {});
  assert.deepEqual(stale, { hbos: 'hbos' });
});

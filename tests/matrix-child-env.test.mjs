import test from 'node:test';
import assert from 'node:assert/strict';
import { childEnvironment } from '../scripts/matrix-unified-adapters.mjs';

test('child environment keeps Electron Node mode and explicit MATRIX overrides', () => {
  const env = childEnvironment({
    HOME: '/tmp/home',
    PATH: '/usr/bin:/bin',
    ELECTRON_RUN_AS_NODE: '1',
    MATRIX_CACHE_TABLES_TTL_HOURS: '24',
    NODE_OPTIONS: '--require /tmp/unsafe-preload.cjs',
  });
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.MATRIX_CACHE_TABLES_TTL_HOURS, '24');
  assert.equal(env.NODE_OPTIONS, undefined);
});

test('child environment omits Electron Node mode when the host is plain Node', () => {
  const env = childEnvironment({HOME: '/tmp/home', PATH: '/usr/bin:/bin'});
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

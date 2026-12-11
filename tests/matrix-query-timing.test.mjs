import test from 'node:test';
import assert from 'node:assert/strict';
import {withQueryTiming, measureQueryStage, recordAuthMode} from '../scripts/matrix-query-timing.mjs';

test('keeps timing context isolated across overlapping provider calls', async () => {
  const first = withQueryTiming(async () => {
    recordAuthMode('sessionCheck');
    await measureQueryStage('authMs', () => new Promise(resolve => setImmediate(resolve)));
    return {structuredContent: {ok: true}};
  });
  const second = withQueryTiming(async () => {
    recordAuthMode('memory');
    await measureQueryStage('matrixRequestMs', async () => {});
    return {structuredContent: {ok: true}};
  });
  const [checked, reused] = (await Promise.all([first, second])).map(result => result._meta.matrixQueryTiming);
  assert.equal(checked.authMode, 'sessionCheck');
  assert(checked.authMs >= 0);
  assert.equal(checked.matrixRequestMs, undefined);
  assert.equal(reused.authMode, 'memory');
  assert(reused.matrixRequestMs >= 0);
  assert.equal(reused.authMs, undefined);
});

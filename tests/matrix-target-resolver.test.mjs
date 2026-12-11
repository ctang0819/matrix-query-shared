import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveInstanceTarget, resolveDatabaseCode } from '../scripts/matrix-target-resolver.mjs';

const profile = { id: 'fixture', envCode: 'prod', defaultInstanceId: 1, defaultInstanceName: 'Default', aliases: {
  instanceAliases: { his: 'Explicit' }, databaseAliases: { emr: 'emr_db' }, databasePreferredInstances: { emr_db: 'Preferred' },
} };
const rows = [{ InstanceId: 1, InstanceName: 'Default' }, { InstanceId: 2, InstanceName: 'Explicit' }, { InstanceId: 3, InstanceName: 'Preferred' }];
const deps = (overrides = {}) => ({ getProfile: async () => profile, listInstances: async () => rows, ...overrides });

test('explicit instance name takes precedence over database preference', async () => {
  const actual = await resolveInstanceTarget({}, { instanceName: 'his', dbCode: 'emr' }, deps());
  assert.equal(actual.instanceId, 2);
  assert.equal(actual.source, 'explicit-name');
});
test('matching ID and name resolve while conflicts reject', async () => {
  assert.equal((await resolveInstanceTarget({}, { instanceId: 2, instanceName: 'Explicit' }, deps())).instanceId, 2);
  await assert.rejects(resolveInstanceTarget({}, { instanceId: 2, instanceName: 'Preferred' }, deps()), { code: 'INSTANCE_TARGET_CONFLICT' });
});
test('requested environment filters targets and reaches metadata loader', async () => {
  let request;
  const data = deps({ listInstances: async (_, options) => { request = options; return [{ id: 2, name: 'Explicit', envCode: 'other' }]; } });
  await assert.rejects(resolveInstanceTarget({}, { instanceId: 2, envCode: 'prod' }, data), { code: 'INSTANCE_NOT_FOUND' });
  assert.equal(request.envCode, 'prod');
});
test('only configured defaults are used and no ID 1 is fabricated', async () => {
  await assert.rejects(resolveInstanceTarget({}, {}, deps({ getProfile: async () => ({ id: 'fixture', envCode: 'prod', aliases: {} }) })), { code: 'INSTANCE_TARGET_UNRESOLVED' });
  await assert.rejects(resolveInstanceTarget({}, {}, deps({ listInstances: async () => [] })), { code: 'INSTANCE_NOT_FOUND' });
  assert.equal((await resolveInstanceTarget({}, { dbCode: 'emr' }, deps())).instanceId, 3);
});
test('scoped resolvers remain authoritative and environment conflicts reject', async () => {
  let called;
  const client = { resolveScopedInstance: async options => { called = options; return { instanceId: 7, envCode: 'fixed' }; } };
  assert.equal((await resolveInstanceTarget(client, { instanceId: 7 })).instanceId, 7);
  assert.deepEqual(called, { instanceId: 7 });
  await assert.rejects(resolveInstanceTarget(client, { envCode: 'other' }), { code: 'INSTANCE_TARGET_CONFLICT' });
});
test('database aliases preserve explicit names and missing defaults do not guess oc', async () => {
  assert.equal(await resolveDatabaseCode({ dbCode: 'emr' }, deps()), 'emr_db');
  assert.equal(await resolveDatabaseCode({ dbCode: 'literal_db' }, deps()), 'literal_db');
  await assert.rejects(resolveDatabaseCode({}, deps()), { code: 'MISSING_DB_CODE' });
});

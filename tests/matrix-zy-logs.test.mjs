import assert from 'node:assert/strict';
import test from 'node:test';
import {filterZyLogs, parsePublishLogin, queryZyLogs, selectZyHost, selectZyLogFile} from '../scripts/matrix-zy-logs.mjs';

const row = (name, ip) => '| ' + name[0] + ' | \x60' + name + '\x60 | \x60' + ip + '\x60 | fixture |';

test('Publish lookup stays within the app and cluster, and rejects an ambiguous explicit instance', () => {
  const inventory = [
    row('A-ac-01', '192.168.1.2'), row('A-ac-01', '192.168.1.3'), row('A-qc-ac-02', '192.168.1.4'),
    row('B-ac-01', '192.168.2.2'), row('B-acl-01', '192.168.2.3'), row('B-station-manage-01', '192.168.2.4'),
  ].join('\n');
  assert.deepEqual(selectZyHost(inventory, 'A', 'ac'), {name: 'A-qc-ac-02', ip: '192.168.1.4', candidates: 2});
  assert.throws(() => selectZyHost(inventory, 'A', 'ac', 'A-ac-01'), {code: 'ZY_INSTANCE_IP_CONFLICT'});
  assert.equal(selectZyHost(inventory, 'B', 'ac').name, 'B-ac-01');
  assert.equal(selectZyHost(inventory, 'B', 'app-station-manage').name, 'B-station-manage-01');
  assert.throws(() => selectZyHost(inventory, 'B', 'ac', 'A-ac-01'), {code: 'ZY_INSTANCE_NOT_FOUND'});
  assert.throws(() => selectZyHost(row('B-ac-01', '203.0.113.17'), 'B', 'ac'), {code: 'ZY_INSTANCE_NOT_FOUND'});
  assert.throws(() => selectZyHost([row('A-ac-01', '192.168.1.2'), row('A-ac-02', '192.168.1.3')].join('\n'), 'A', 'ac'), {code: 'ZY_INSTANCE_AMBIGUOUS'});
});

test('reads the authorized configuration as data and rejects caller supplied command or path', async () => {
  const config = 'spawn ssh reader@host.example -p 1234\n"reader@host.example\'s password:" {send "fixture\\r"}\n';
  assert.equal(parsePublishLogin(config).port, '1234');
  assert.throws(() => parsePublishLogin(config.replace('fixture', '$env(TEST)')), {code: 'ZY_SSH_CONFIG_INVALID'});
  await assert.rejects(queryZyLogs({cluster: 'A'}, {appCode: 'ac', path: '/tmp/fixture'}), {code: 'INVALID_ARGUMENT'});
});

test('filters literal text in multiline entries and reports bounded file coverage', () => {
  const fixture = Buffer.from([
    '2026-12-06 10:00:00.123 first',
    '  stack marker[1]',
    '2026-12-06 10:01:00.000 marker[1]',
    '2026-12-06 10:02:00.000 marker[1]',
    '2026-12-06 10:01:30.000 marker11',
  ].join('\n'));
  const window = {start: Date.parse('2026-12-06T10:00:00+08:00'), end: Date.parse('2026-12-06T10:02:00+08:00')};
  const data = filterZyLogs(fixture, {appCode: 'ac', message: 'marker[1]', offset: 1, limit: 1}, window, {name: 'A-ac-01'});
  assert.equal(data.matchedInRead, 2);
  assert.equal(data.logs[0].time, '2026-12-06T10:00:00.123+08:00');
  assert.match(data.logs[0].message, /\n  stack marker\[1\]/);
  assert.equal(data.coverage.complete, false);
});

test('selects application log directories by flexible name fragments but excludes common startup directories', () => {
  const files = [
    {path: '/home/admin/logs/bootstrap/log-error.log'},
    {path: '/home/admin/logs/other-foundation-worker/log-error.log'},
    {path: '/home/admin/logs/service-foundation/log-error.log'},
    {path: '/home/admin/logs/eagleeye/foundation.log'},
  ];
  assert.equal(selectZyLogFile(files, 'foundation', 'error_log'), '/home/admin/logs/service-foundation/log-error.log');
  assert.equal(selectZyLogFile([{path: '/home/admin/logs/bootstrap/log-error.log'}], 'foundation', 'error_log'), null);
});

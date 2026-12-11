import test from 'node:test';
import assert from 'node:assert/strict';
import { annotateUnsearchedAllowlist, summarizeMqCluster } from '../scripts/matrix-unified-result.mjs';

test('MQ cluster summary keeps addresses and key metrics without the full broker dump', () => {
  const full = {
    target: {instanceId: 13, instanceName: 'A', envCode: 'yhyy'},
    coverage: {complete: true},
    success: true,
    data: {
      brokerServer: {
        'mq-broker-0': {
          0: {putTps: '1 2 3', getTotalTps: '4 5 6', dispatchBehindBytes: '0',
            commitLogDirCapacity: 'Total : 2 TiB', brokerVersionDesc: 'V4_8_0', huge: 'x'.repeat(1000)},
          1: {putTps: '0', getTotalTps: '0', dispatchBehindBytes: '0',
            commitLogDirCapacity: 'Total : 1 TiB', brokerVersionDesc: 'V4_8_0'},
        },
      },
      clusterInfo: {
        brokerAddrTable: {'mq-broker-0': {brokerAddrs: {0: '10.0.0.1:10911', 1: '10.0.0.2:10911'}}},
        clusterAddrTable: {'mq-broker': ['mq-broker-0']},
      },
    },
  };
  const summary = summarizeMqCluster(full);
  assert.equal(summary.truncated, true);
  assert.equal(summary.target.instanceId, 13);
  assert.equal(summary.data.summary.brokerCount, 1);
  assert.deepEqual(summary.data.summary.brokers[0].addresses, {0: '10.0.0.1:10911', 1: '10.0.0.2:10911'});
  assert.equal(summary.data.summary.brokers[0].nodes[0].putTps, '1 2 3');
  assert.equal(summary.data.summary.brokers[0].nodes[0].huge, undefined);
  assert.deepEqual(summary.data.clusterInfo.clusterAddrTable, {'mq-broker': ['mq-broker-0']});
  assert(!('brokerServer' in summary.data));
  assert.match(summary.data.note, /detail=full/);
});

test('an allowlist that matched no instance is never reported as ok', () => {
  const unsearched = annotateUnsearchedAllowlist({
    matches: [],
    coverage: {source: 'allowlist', configured: ['6', '7'], searched: [], missing: ['6', '7']},
  });
  assert.equal(unsearched.coverage.complete, false);
  assert.equal(unsearched.coverage.reason, 'allowlist_unmatched');
  assert.match(unsearched.coverage.note, /未搜索任何库表/);

  // An empty allowlist means "search every visible instance", not a miss.
  const emptyAllowlist = {matches: [], coverage: {source: 'allowlist', configured: [], searched: [], missing: []}};
  assert.equal(annotateUnsearchedAllowlist(emptyAllowlist).coverage.complete, undefined);

  // A successful search keeps its coverage untouched.
  const searched = {matches: [1], coverage: {source: 'allowlist', configured: ['a'], searched: ['a'], missing: []}};
  assert.equal(annotateUnsearchedAllowlist(searched), searched);

  // Anything that is not an allowlist search is left alone.
  const other = {coverage: {source: 'cache', complete: false}};
  assert.equal(annotateUnsearchedAllowlist(other), other);
  assert.equal(annotateUnsearchedAllowlist(null), null);
});

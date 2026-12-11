import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeMqCluster } from '../scripts/matrix-unified-result.mjs';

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

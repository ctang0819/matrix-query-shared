// Keep large MQ cluster payloads out of the default response. The full broker
// metric dump remains available through detail=full.
export function summarizeMqCluster(data) {
  const body = data?.data ?? {};
  const servers = body.brokerServer ?? {};
  const brokerTable = body.clusterInfo?.brokerAddrTable ?? {};
  const brokers = Object.entries(servers).map(([name, nodes]) => ({
    brokerName: name,
    addresses: brokerTable[name]?.brokerAddrs ?? null,
    nodes: Object.fromEntries(Object.entries(nodes ?? {}).map(([id, metrics]) => [id, {
      putTps: metrics?.putTps ?? null,
      getTotalTps: metrics?.getTotalTps ?? null,
      dispatchBehindBytes: metrics?.dispatchBehindBytes ?? null,
      disk: metrics?.commitLogDirCapacity ?? null,
      version: metrics?.brokerVersionDesc ?? null,
    }])),
  }));
  return {
    ...data,
    data: {
      summary: {brokerCount: brokers.length, brokers},
      clusterInfo: body.clusterInfo ?? null,
      note: 'detail=summary；完整 brokerServer 指标请传 detail=full。',
    },
    truncated: true,
  };
}

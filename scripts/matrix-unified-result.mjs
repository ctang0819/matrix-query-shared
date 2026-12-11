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

// `find_*` and `locate_table` search only the instances named by the profile's
// locateInstances allowlist. When none of those names matches a visible
// instance the search covers nothing, and reporting `ok` with zero matches reads
// as "this database does not exist" when in fact nothing was read. Mark the
// result incomplete and say why.
export function annotateUnsearchedAllowlist(data) {
  const coverage = data?.coverage;
  if (coverage?.source !== 'allowlist') return data;
  if (!Array.isArray(coverage.searched) || coverage.searched.length > 0) return data;
  if (!Array.isArray(coverage.configured) || coverage.configured.length === 0) return data;
  return {
    ...data,
    coverage: {
      ...coverage, complete: false, reason: 'allowlist_unmatched',
      note: '配置的 locateInstances 未匹配到任何可见实例，本次未搜索任何库表；请核对配置里的实例名。',
    },
  };
}

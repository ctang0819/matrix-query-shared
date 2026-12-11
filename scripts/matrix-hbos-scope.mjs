import { MatrixQueryError } from "./matrix-client.mjs";
import { listCachedInstances } from "./matrix-metadata-cache.mjs";

export const HBOS_TEST = Object.freeze({
  baseUrl: "http://matrix.cfuture.shop",
  envCode: "hbos-test",
  envName: "HBOS1.0测试基准环境",
  clusterProperty: "mysql",
});

// Apply the environment at both instance resolution and SQL dispatch.
export function scopeHbosClient(client, defaultInstanceName) {
  const listEnvironments = client.listEnvironments.bind(client);
  client.listEnvironments = async () =>
    (await listEnvironments()).filter(({ envCode }) => envCode === HBOS_TEST.envCode);

  const listInstances = client.listInstances.bind(client);
  client.listInstances = ({ needFilter } = {}) =>
    listInstances({ ...HBOS_TEST, needFilter });

  client.resolveScopedInstance = async ({ instanceId, instanceName, refresh } = {}) => {
    const requestedName = instanceName ?? (instanceId === undefined ? defaultInstanceName : undefined);
    const instances = await listCachedInstances(client, { ...HBOS_TEST, refresh });
    const matches = instances.filter((instance) =>
      (instanceId === undefined || Number(instance.InstanceId ?? instance.id) === instanceId) &&
      (requestedName === undefined || (instance.InstanceName ?? instance.name) === requestedName)
    );
    if (matches.length !== 1) {
      throw new MatrixQueryError("Instance must match exactly one MySQL instance in HBOS1.0测试基准环境.", {
        code: "OUT_OF_SCOPE",
      });
    }
    return {
      instanceId: Number(matches[0].InstanceId ?? matches[0].id),
      instanceName: matches[0].InstanceName ?? matches[0].name,
      envCode: HBOS_TEST.envCode,
      source: "hbos-test",
    };
  };

  const querySql = client.querySql.bind(client);
  client.querySql = async (options) => {
    await client.resolveScopedInstance({ instanceId: options.instanceId });
    return querySql({ ...options, envCode: HBOS_TEST.envCode });
  };
}

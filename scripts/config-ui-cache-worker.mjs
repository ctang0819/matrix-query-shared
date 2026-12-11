import { createAuthenticatedClient } from './matrix-session-cache.mjs';
import { warmMetadataCache } from './matrix-metadata-cache.mjs';
import { getProfile } from './profile-store.mjs';
import { effectiveProfile } from './config-ui-inventory.mjs';

try {
  const profile = effectiveProfile(await getProfile(process.argv[2]));
  const client = await createAuthenticatedClient({ ...profile.credentials, baseUrl: profile.baseUrl, proxy: profile.proxy?.host ? profile.proxy : undefined });
  if (!client.userInfo) throw new Error('未能验证登录会话。');
  const summary = await warmMetadataCache(client, { envCode: profile.envCode, clusterProperty: profile.clusterProperty || 'mysql', allInstances: true, includeTables: true, refresh: true });
  if (!summary.envs || !summary.instances) throw new Error('没有查到该环境的可见实例。');
  process.stdout.write(JSON.stringify(summary));
} catch {
  process.exitCode = 1;
}

import './block-network.mjs';
import { MatrixClient } from '../../scripts/matrix-client.mjs';

Object.assign(MatrixClient.prototype, {
  async login() { this.token = 'test-only'; },
  async getLoginUserInfo() { return {success:true}; },
  async listInstances({envCode}) {
    if (envCode !== 'fixture') throw Error('Unexpected fixture environment');
    return [{InstanceId:7,InstanceName:'Fixture HIS',envCode}];
  },
  async listDatabasesWithSplit() { return [{dbCode:'fixture_db'},{dbCode:'other_fixture_db'}]; },
  async listTables() { return ['fixture_order']; },
  async listColumns() { return [{fieldCode:'id'}]; },
  async queryRows({envCode,instanceId,dbCode,sqlContent}) {
    if (envCode !== 'fixture' || instanceId !== 7 || !dbCode.endsWith('fixture_db')) throw Error('Wrong query target');
    if (sqlContent.startsWith('SELECT 1 FROM')) return [{1:1}];
    if (dbCode !== 'fixture_db' || !/\bLIMIT 2$/i.test(sqlContent)) throw Error('Unexpected fixture query');
    return [{id:1},{id:2}];
  },
});

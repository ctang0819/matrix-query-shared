import test from 'node:test';
import assert from 'node:assert/strict';
import { xxlApi, xxlInstances, runXxlJobOperation, registerXxlJobTools } from '../scripts/matrix-xxljob.mjs';
import { z } from 'zod';

function client() {
  const requests = [];
  return { requests, async request(path, options) {
    requests.push({ path, body: options?.body ? JSON.parse(options.body) : undefined });
    if (path.endsWith('instance/list')) return { ok: true, json: { success: true, data: [{ instanceCode: 'xxlJob-ClusterA', instanceName: 'A' }, { instanceCode: null, instanceName: 'broken' }] } };
    if (path.includes('jobInfo/pageList')) return { ok: true, json: { success: true, data: { dataSource: [{ id: 1454, jobGroup: 89, jobDesc: '疫苗任务', executorHandler: 'VmsJob', scheduleType: 'CRON', scheduleConf: '0 0/10 * * * ?', triggerStatus: 1, author: 'a', addTime: 't' }], pageInfo: { total: 1 } } } };
    if (path.includes('jobLog/pageList')) return { ok: true, json: { success: true, data: { dataSource: [{ id: 1575168, jobId: 1417, jobGroup: 64, executorHandler: 'smartReportAiSummaryTask', triggerCode: 200, handleCode: 500, handleMsg: 'boom', executorAddress: 'http://10.0.0.1:9999/', triggerTime: 't1', triggerMsg: '调度机器：x<br>路由策略：随机<span style="color:red">高亮</span>' }], pageInfo: { total: 30 } } } };
    if (path.includes('jobLog/logDetail')) return { ok: true, json: { success: true, data: { fromLineNum: 0, logContent: 'java.lang.NullPointerException' } } };
    return { ok: false, status: 404, json: { success: false, errorMsg: 'not found' } };
  } };
}

test('xxljob api blocks write endpoints and lists instances', async () => {
  const c = client();
  await assert.rejects(xxlApi(c, 'jobInfo/trigger', {}, 'code'), { code: 'XXLJOB_OPERATION_FORBIDDEN' });
  assert.equal(c.requests.length, 0);
  const instances = await xxlInstances(c);
  assert.deepEqual(instances, [{ instanceCode: 'xxlJob-ClusterA', instanceName: 'A' }]);
});

test('jobs and job_logs push filters, page server-side and clean trigger HTML', async () => {
  const c = client();
  const jobs = await runXxlJobOperation(c, 'jobs', { instanceCode: 'xxlJob-ClusterA', executorHandler: 'Vms', length: 5 });
  assert.match(c.requests.at(-1).path, /jobInfo\/pageList\?instanceCode=xxlJob-ClusterA$/);
  assert.equal(c.requests.at(-1).body.executorHandler, 'Vms');
  assert.equal(c.requests.at(-1).body.triggerStatus, -1);
  assert.equal(jobs.rows[0].id, 1454);
  assert.equal(jobs.total, 1);
  assert.equal(jobs.coverage.complete, true);
  assert.deepEqual(jobs.filters, { executorHandler: 'Vms' });

  const logs = await runXxlJobOperation(c, 'job_logs', { instanceCode: 'xxlJob-ClusterA', logStatus: 2, jobId: 1417 });
  assert.equal(c.requests.at(-1).body.logStatus, 2);
  const row = logs.rows[0];
  assert.equal(row.logId, 1575168);
  assert.equal(row.handleCode, 500);
  assert.equal(row.triggerMsg.includes('<br>') || row.triggerMsg.includes('<span'), false);
  assert.match(row.triggerMsg, /路由策略：随机/);
  assert.equal(logs.coverage.hasMore, true);
  assert.deepEqual(logs.filters, { jobId: 1417, logStatus: 2 });

  const paged = await runXxlJobOperation(c, 'jobs', { instanceCode: 'xxlJob-ClusterA', start: 40, length: 20 });
  assert.equal(c.requests.at(-1).body.start, 40);
  assert.equal(paged.start, 40);

  await assert.rejects(runXxlJobOperation(c, 'job_logs', { instanceCode: 'x', logStatus: 9 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(runXxlJobOperation(c, 'job_logs', { instanceCode: 'x', filterTime: 'bad' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(runXxlJobOperation(c, 'jobs', {}), { code: 'INVALID_ARGUMENT' });
});

test('log_detail requires the identifiers from a job_logs row', async () => {
  const c = client();
  await assert.rejects(runXxlJobOperation(c, 'log_detail', { instanceCode: 'x', logId: 1 }), { code: 'INVALID_ARGUMENT' });
  const detail = await runXxlJobOperation(c, 'log_detail', { instanceCode: 'x', logId: 1575168, executorAddress: 'http://10.0.0.1:9999/', triggerTime: 't1' });
  assert.match(c.requests.at(-1).path, /jobLog\/logDetail\?instanceCode=x$/);
  assert.equal(c.requests.at(-1).body.logId, 1575168);
  assert.match(detail.logContent, /NullPointerException/);
});

test('xxljob tools register read-only with instance discovery', () => {
  const registered = [];
  registerXxlJobTools({ registerTool: (name, definition) => registered.push({ name, ...definition }) }, { z });
  assert.equal(registered.length, 5);
  assert(registered.every(t => t.annotations.readOnlyHint && !t.annotations.destructiveHint));
  assert(registered.every(t => !/(trigger|start|stop|add|remove|update)/.test(t.name)));
});

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const archiveDescription = '仅在用户明确要求归档时调用。按本次排查返回的 archiveCallId 保存本机 JSON。可补充采集阶段及影响后续判断的关键证据。';

export const archiveContextSchema = z.strictObject({
  collection: z.enum(['initial', 'recheck', 'mixed']).describe('记录来自首次排查、事后复查，或两者都有。'),
  keyEvidence: z.array(z.strictObject({
    callId: z.string().min(1).describe('必须属于本次归档的 callIds。'),
    finding: z.string().min(1).max(600).regex(/\S/).describe('该调用实际观察到的事实。'),
    impact: z.string().min(1).max(600).regex(/\S/).describe('该事实如何改变判断或下一步。'),
  })).min(1).max(20).optional(),
});

function compactResult(result) {
  if (result.structuredContent == null || !Array.isArray(result.content)) return result;
  const structuredJson = JSON.stringify(result.structuredContent);
  const content = result.content.filter(block =>
    block.type !== 'text' || block.text !== structuredJson || Object.keys(block).length !== 2);
  return {...result, content};
}

export function createDiagnosisArchive() {
  const calls = new Map();
  let sequence = 0;

  async function record(tool, args, run) {
    const callId = randomUUID();
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const order = ++sequence;
    // Login arguments authenticate the transport and are outside the diagnostic input.
    const {username, password, ...queryArgs} = args || {};
    const input = structuredClone(queryArgs);
    const result = await run();
    const entry = {
      callId, sequence: order, tool, startedAt,
      durationMs: Math.round(performance.now() - started),
      arguments: input, result: structuredClone(result),
    };
    calls.set(callId, entry);
    if (calls.size > 100) calls.delete(calls.keys().next().value);
    return {
      ...result,
      content: [...(result.content || []), {type: 'text', text: 'archiveCallId: ' + callId}],
    };
  }

  async function save({confirmation, callIds, summary, context}) {
    if (confirmation !== 'user_confirmed') {
      throw Object.assign(new Error('请在用户明确要求本次归档后调用。'), {code: 'ARCHIVE_CONFIRMATION_REQUIRED'});
    }
    if (!Array.isArray(callIds) || callIds.length < 1 || callIds.length > 100 ||
        callIds.some(id => !calls.has(id))) {
      throw Object.assign(new Error('请提供当前进程返回的 archiveCallId。部分调用可能已过期或来自其他连接。'), {
        code: 'ARCHIVE_CALL_UNAVAILABLE',
      });
    }
    if (summary !== undefined && (typeof summary !== 'string' || summary.length > 4000)) {
      throw Object.assign(new Error('归档摘要须为不超过 4000 字符的文本。'), {code: 'INVALID_ARGUMENT'});
    }
    const selectedIds = new Set(callIds);
    const parsed = archiveContextSchema.optional().safeParse(context);
    if (!parsed.success) {
      throw Object.assign(new Error('归档上下文格式无效，请检查采集阶段和关键证据。'), {code: 'INVALID_ARGUMENT'});
    }
    if (parsed.data?.keyEvidence?.some(entry => !selectedIds.has(entry.callId))) {
      throw Object.assign(new Error('关键证据的 callId 必须属于本次归档的 callIds。'), {code: 'ARCHIVE_EVIDENCE_OUT_OF_SCOPE'});
    }
    const selected = [...selectedIds].map(id => calls.get(id)).sort((a, b) => a.sequence - b.sequence)
      .map(entry => ({...entry, result: compactResult(entry.result)}));
    const directory = path.resolve(process.env.MATRIX_DIAGNOSIS_ARCHIVE_DIR ||
      path.join(homedir(), '.codex', 'matrix-query', 'diagnosis-archives'));
    const archiveId = randomUUID();
    const filePath = path.join(directory, archiveId + '.json');
    const temporary = filePath + '.tmp';
    try {
      await mkdir(directory, {recursive: true, mode: 0o700});
      await chmod(directory, 0o700);
      const payload = {
        schemaVersion: 2, archiveId, archivedAt: new Date().toISOString(), summary, context: parsed.data, calls: selected,
      };
      await writeFile(temporary, JSON.stringify(payload, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
      await rename(temporary, filePath);
    } catch (cause) {
      await rm(temporary, {force: true}).catch(() => {});
      throw Object.assign(new Error('无法写入本地 Matrix 归档。', {cause}), {code: 'ARCHIVE_WRITE_FAILED'});
    }
    return {archiveId, filePath, callCount: selected.length};
  }

  return {record, save};
}

export function registerDiagnosisArchive(server, {z, prefix}) {
  const archive = createDiagnosisArchive();
  const register = server.registerTool.bind(server);
  const archiveName = prefix + '_matrix_diagnosis_archive';
  server.registerTool = (name, definition, handler) => {
    if (name.endsWith('_diagnosis_replay')) return register(name, definition, handler);
    return register(name, definition, async (args, extra) => archive.record(name, args, async () => {
      try {
        return await handler(args, extra);
      } catch (error) {
        return {isError: true, content: [{type: 'text', text: error.message || String(error)}]};
      }
    }));
  };
  register(archiveName, {
    description: archiveDescription,
    inputSchema: {
      confirmation: z.literal('user_confirmed'),
      callIds: z.array(z.string()).min(1).max(100),
      summary: z.string().max(4000).optional(),
      context: archiveContextSchema.optional(),
    },
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false},
  }, async args => {
    try {
      const data = await archive.save(args);
      return {structuredContent: data, content: [{type: 'text', text: JSON.stringify(data)}]};
    } catch (error) {
      const data = {error: {code: error.code, message: error.message}};
      return {isError: true, structuredContent: data, content: [{type: 'text', text: JSON.stringify(data)}]};
    }
  });
}

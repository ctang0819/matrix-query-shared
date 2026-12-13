#!/usr/bin/env node
// Keep the DSH skill copy in sync with the marketplace source.
//
// DSH loads ~/.dsh/skills/matrix-query/SKILL.md directly; it is a published
// copy, not a symlink. That copy drifted once — it kept a playbook written
// before trace_search / log_stats / xxljob / pod_events existed — so it is now
// generated from the marketplace source plus one DSH-only note about the tool
// prefix. Re-run this after editing the marketplace copy.
//
//   node scripts/sync-dsh-skill.mjs          # write the copy
//   node scripts/sync-dsh-skill.mjs --check  # exit 1 when the copy is stale
import { readFile, writeFile, readdir, mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIR = path.join(ROOT, 'marketplace', 'plugins', 'matrix-query', 'skills', 'matrix-query');
const TARGET_DIR = process.env.MATRIX_DSH_SKILL_DIR ?? path.join(homedir(), '.dsh', 'skills', 'matrix-query');
const SKIP = new Set(['.DS_Store']);
const PREFIX = 'mcp__matrix-query__';
const BT = String.fromCharCode(96);

const DSH_NOTE = [
  '> DSH 中的工具名带服务器前缀，实际调用 ' + BT + PREFIX + 'matrix_*' + BT + '（例如 ' + BT + PREFIX + 'matrix_logs' + BT + '）；下文用短名 ' + BT + 'matrix_*' + BT + '。',
  '<!-- 本文件由 ~/.codex/matrix-query-shared/scripts/sync-dsh-skill.mjs 生成：改内容请改 marketplace 副本后重跑，勿直接编辑。 -->',
].join('\n');

export function renderSkill(source) {
  const lines = source.split('\n');
  const heading = lines.findIndex(line => line.trim() === '# Matrix Query');
  if (heading < 0) throw new Error('marketplace SKILL.md 缺少 "# Matrix Query" 标题，无法插入 DSH 说明');
  return [...lines.slice(0, heading + 1), '', DSH_NOTE, ...lines.slice(heading + 1)].join('\n');
}

async function exists(target) {
  try { await stat(target); return true; } catch { return false; }
}

async function walk(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out.sort();
}

async function expectedFiles() {
  const files = new Map();
  files.set('SKILL.md', renderSkill(await readFile(path.join(SOURCE_DIR, 'SKILL.md'), 'utf8')));
  const refDir = path.join(SOURCE_DIR, 'references');
  if (await exists(refDir)) {
    for (const rel of await walk(refDir)) {
      files.set(path.join('references', rel), await readFile(path.join(refDir, rel)));
    }
  }
  return files;
}

const check = process.argv.includes('--check');
const files = await expectedFiles();

if (check && !await exists(TARGET_DIR)) {
  console.log('跳过：' + TARGET_DIR + ' 不存在（本机未安装 DSH）。');
  process.exit(0);
}

const stale = [];
for (const [rel, content] of files) {
  let current = null;
  try { current = await readFile(path.join(TARGET_DIR, rel)); } catch {}
  const wanted = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  if (!current || !current.equals(wanted)) stale.push(rel);
}

if (!stale.length) {
  console.log('已同步：' + TARGET_DIR + '（' + files.size + ' 个文件）');
  process.exit(0);
}
if (check) {
  console.error('过期文件（' + stale.length + '）：' + stale.join(', '));
  console.error('重新同步：node scripts/sync-dsh-skill.mjs');
  process.exit(1);
}
for (const rel of stale) {
  const target = path.join(TARGET_DIR, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, files.get(rel));
}
console.log('已同步：' + TARGET_DIR + '（更新 ' + stale.length + ' 个：' + stale.join(', ') + '）');

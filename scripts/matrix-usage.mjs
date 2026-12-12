import { appendFile, rename, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const WORK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'work');
export const USAGE_PATH = process.env.MATRIX_USAGE_LOG || path.join(WORK_DIR, 'usage.jsonl');
const ROTATE_BYTES = 2_000_000;
let disabled = process.env.MATRIX_USAGE_TELEMETRY === '0' || process.env.MATRIX_UNIFIED_TEST_PRELOAD !== undefined;

// Local-only call telemetry: tool name, profile, error flag and duration. No
// arguments, no business data, no network. Telemetry failures must never
// affect tool results, so every error path silences the recorder instead.
export async function recordUsage({tool, profile, isError, errorCode, durationMs}, {path: filePath = USAGE_PATH} = {}) {
  if (disabled || !tool) return;
  try {
    try {
      const info = await stat(filePath);
      if (info.size > ROTATE_BYTES) await rename(filePath, filePath + '.1');
    } catch {}
    const line = JSON.stringify({
      ts: new Date().toISOString(), tool,
      ...(profile ? {profile} : {}), isError: Boolean(isError),
      ...(errorCode ? {errorCode} : {}), durationMs: Math.round(durationMs),
    }) + '\n';
    await appendFile(filePath, line, {mode: 0o600});
  } catch {
    disabled = true;
  }
}

const quantile = (sorted, q) => sorted.length
  ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;

export function aggregateUsage(lines, {days, toolFilter} = {}) {
  const cutoff = days ? Date.now() - days * 86_400_000 : 0;
  const stats = new Map();
  let parsed = 0, skipped = 0;
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { skipped++; continue; }
    if (!event?.tool) { skipped++; continue; }
    if (cutoff && Date.parse(event.ts) < cutoff) continue;
    if (toolFilter && !event.tool.includes(toolFilter)) continue;
    parsed++;
    const entry = stats.get(event.tool) ?? {tool: event.tool, calls: 0, errors: 0, durations: [], lastTs: null};
    entry.calls++;
    if (event.isError) entry.errors++;
    if (Number.isFinite(event.durationMs)) entry.durations.push(event.durationMs);
    if (!entry.lastTs || event.ts > entry.lastTs) entry.lastTs = event.ts;
    stats.set(event.tool, entry);
  }
  const rows = [...stats.values()].map(({durations, ...rest}) => {
    const sorted = [...durations].sort((a, b) => a - b);
    return {...rest, p50Ms: quantile(sorted, 0.5), p95Ms: quantile(sorted, 0.95), maxMs: durations.length ? sorted[sorted.length - 1] : null};
  }).sort((a, b) => b.calls - a.calls);
  return {parsed, skipped, rows, totalCalls: parsed, totalErrors: rows.reduce((n, row) => n + row.errors, 0)};
}

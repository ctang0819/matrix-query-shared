#!/usr/bin/env node
// Aggregate local usage telemetry written by matrix-usage.mjs.
// Usage: node scripts/usage-report.mjs [--days 7] [--tool substr]
import { readFile } from 'node:fs/promises';
import { aggregateUsage, USAGE_PATH } from './matrix-usage.mjs';

const args = process.argv.slice(2);
const flag = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args.splice(index, 2)[1] : undefined;
};
const days = Number(flag('--days')) || undefined;
const toolFilter = flag('--tool');

const lines = [];
for (const filePath of [USAGE_PATH + '.1', USAGE_PATH]) {
  try { lines.push(...(await readFile(filePath, 'utf8')).split('\n').filter(Boolean)); }
  catch {}
}
const {parsed, skipped, rows, totalCalls, totalErrors} = aggregateUsage(lines, {days, toolFilter});
console.log(`events=${parsed}${skipped ? ` unparsable=${skipped}` : ''} calls=${totalCalls} errors=${totalErrors}${days ? ` window=${days}d` : ''}`);
for (const row of rows) {
  const rate = row.calls ? Math.round(row.errors / row.calls * 100) : 0;
  console.log(`${row.tool.padEnd(34)} calls=${String(row.calls).padStart(5)} err=${String(rate).padStart(3)}%  p50=${row.p50Ms}ms  p95=${row.p95Ms}ms  max=${row.maxMs}ms  last=${row.lastTs?.slice(0, 16) ?? '-'}`);
}

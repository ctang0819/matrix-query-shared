// Deterministic findings for the unified investigation path. The Yuhang
// adapter already derives these; the other hospitals returned raw sources only,
// so a caller had to read every log row to notice a repeated exception.
//
// Every finding restates evidence that is already in the response. Nothing here
// guesses a cause, and an empty list means the collected sources showed no
// error-level row, restart, backlog or failed track.

const MAX_LOG_FINDINGS = 5;
const MAX_ROW_FINDINGS = 10;

// Collapse the variable parts of a message so repeated exceptions group. Kept
// deliberately shallow: ids and numbers only, because over-normalising merges
// genuinely different failures into one line.
//
// The signature is taken from the head of the message. A row whose head is a
// mid-stack fragment (the log pipeline truncates long entries) therefore gets
// its own group instead of joining its siblings. That under-merges rather than
// mis-merges, and `sample` still carries the original text.
export function logSignature(message) {
  return String(message)
    .replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g, '<uuid>')
    .replace(/\b[0-9a-fA-F]{16,}\b/g, '<hex>')
    // No word boundaries: numbers glued to units ("3000ms") are just as variable.
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function logLevelCounts(rows = []) {
  const counts = {};
  for (const row of rows) {
    const level = String(row?.level ?? '').trim().toUpperCase();
    if (!level) continue;
    counts[level] = (counts[level] ?? 0) + 1;
  }
  return counts;
}

export function logErrorFindings(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const level = String(row?.level ?? '').trim().toUpperCase();
    if (level !== 'ERROR' && level !== 'FATAL') continue;
    const sample = String(row.message ?? '').trim();
    if (!sample) continue;
    const signature = logSignature(sample);
    const existing = groups.get(signature);
    if (existing) {
      existing.count += 1;
      continue;
    }
    groups.set(signature, {
      type: 'log_errors', level, signature, count: 1, sample: sample.slice(0, 200),
      ...(row.podName ? {podName: row.podName} : {}), ...(row.traceId ? {traceId: row.traceId} : {}),
    });
  }
  return [...groups.values()].sort((left, right) => right.count - left.count).slice(0, MAX_LOG_FINDINGS);
}

function podFindings(rows = []) {
  return rows
    .map(row => ({row, restarts: Number(row?.RestartNum ?? 0)}))
    .filter(entry => Number.isFinite(entry.restarts) && entry.restarts > 0)
    .sort((left, right) => right.restarts - left.restarts)
    .slice(0, MAX_ROW_FINDINGS)
    .map(({row, restarts}) => ({
      type: 'pod_restarts', podName: row.name, restartCount: restarts,
      ...(row.NodeName ? {node: row.NodeName} : {}), ...(row.Health !== undefined ? {health: row.Health} : {}),
    }));
}

function backlogFindings(groups = []) {
  return groups
    .map(group => ({group, delay: Number(group?.delay ?? 0)}))
    .filter(entry => Number.isFinite(entry.delay) && entry.delay > 0)
    .sort((left, right) => right.delay - left.delay)
    .slice(0, MAX_ROW_FINDINGS)
    .map(({group, delay}) => ({
      type: 'mq_backlog', groupId: group.groupId ?? group.group ?? null, delay,
      ...(group.lastConsumeTime ? {lastConsumeTime: group.lastConsumeTime} : {}),
    }));
}

function trackFindings(tracks = []) {
  return tracks
    .filter(track => typeof track?.error === 'string' && track.error.trim())
    .slice(0, MAX_ROW_FINDINGS)
    .map(track => ({
      type: 'mq_track_error', group: track.group ?? track.consumerGroup ?? null,
      status: track.status ?? track.trackType ?? null, error: track.error.trim().slice(0, 300),
    }));
}

function rowsOf(sources, name) {
  const source = sources.find(item => item.source === name && item.status !== 'error');
  return source?.data ?? null;
}

// `sources` is the array the unified router returns: {source, status, data}.
export function deriveFindings(sources = []) {
  const logs = rowsOf(sources, 'logs');
  const findings = [
    ...logErrorFindings(logs?.logs || []),
    ...podFindings(rowsOf(sources, 'monitor_pods')?.rows || []),
    ...backlogFindings(rowsOf(sources, 'mq_subscriptions')?.groups || []),
    ...trackFindings(rowsOf(sources, 'mq_message')?.tracks || []),
  ];
  return findings;
}
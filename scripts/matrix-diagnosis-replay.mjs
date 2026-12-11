const SECRET_KEYS = /pass(word)?|token|secret|cookie|authorization|credential/i;

function redact(value, depth = 0) {
  if (depth > 8) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 20).map(v => redact(v, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, v]) => [
      key, SECRET_KEYS.test(key) ? "[redacted]" : redact(v, depth + 1),
    ]));
  }
  if (typeof value === "string" && value.length > 1200) return `${value.slice(0, 1200)}...[truncated]`;
  return value;
}

export function createDiagnosisRecorder({ maxEntries = 100 } = {}) {
  const entries = [];
  let nextSequence = 1;
  return {
    record(entry) {
      if (entry?.tool?.includes("diagnosis_replay") || entry?.tool?.includes("diagnosis_start")) return;
      entries.push({
        sequence: nextSequence++,
        time: new Date().toISOString(),
        ...redact(entry),
      });
      if (entries.length > maxEntries) entries.splice(0, entries.length - maxEntries);
    },
    snapshot() { return entries.map(redact); },
    clear() { entries.length = 0; },
  };
}

function resultStatus(result) {
  if (result?.isError) return "error";
  const data = result?.structuredContent;
  if (data?.error) return "error";
  if (data?.coverage?.complete === false || data?.coverage?.mayBePartial) return "partial";
  return "observed";
}

export function buildDiagnosisReplay({
  recorder,
  issueSummary = "",
  businessFlow = [],
  dataFlow = [],
  hypotheses = [],
  conclusions = [],
  nextActions = [],
} = {}) {
  const calls = recorder?.snapshot?.() || [];
  const evidence = calls.map(call => ({
    id: `E${call.sequence}`,
    sequence: call.sequence,
    tool: call.tool,
    status: call.status || "observed",
    arguments: call.arguments || {},
    target: call.target || null,
    summary: call.summary || null,
    errorCode: call.errorCode || null,
  }));
  const inferredNext = calls.filter(c => c.status === "error" || c.status === "partial").map(c => ({
    id: `A${c.sequence}`,
    reason: c.status === "error" ? `上一步 ${c.tool} 失败` : `上一步 ${c.tool} 覆盖范围不完整`,
    tool: c.tool,
    arguments: c.arguments || {},
    status: "ready",
  }));
  const knownEvidence = new Set(evidence.map(item => item.id));
  const normalizedConclusions = (Array.isArray(conclusions) ? conclusions : [conclusions]).map((item, index) => {
    const conclusion = typeof item === "string" ? { text: item } : item || {};
    const evidenceIds = Array.isArray(conclusion.evidenceIds) ? conclusion.evidenceIds : [];
    const invalidEvidenceIds = evidenceIds.filter(id => !knownEvidence.has(id));
    const partialEvidenceIds = evidence.filter(e => evidenceIds.includes(e.id) && e.status !== "observed").map(e => e.id);
    return {
      id: conclusion.id || `C${index + 1}`,
      text: conclusion.text || "",
      confidence: conclusion.confidence ?? null,
      evidenceIds,
      validation: {
        hasEvidence: evidenceIds.length > 0,
        invalidEvidenceIds,
        partialEvidenceIds,
        status: invalidEvidenceIds.length ? "invalid_reference" : !evidenceIds.length ? "unsupported" : partialEvidenceIds.length ? "needs_review" : "supported_by_observed_calls",
      },
    };
  });
  const actionIds = new Set(inferredNext.map(action => action.id));
  const actions = (Array.isArray(nextActions) ? nextActions : [nextActions]).filter(Boolean).map((action, index) => {
    let generatedId = `A${inferredNext.length + index + 1}`;
    while (actionIds.has(generatedId)) generatedId = `A${inferredNext.length + index + 2}`;
    actionIds.add(action.id || generatedId);
    return {
      id: action.id || generatedId,
      status: action.tool && action.arguments ? "ready" : "needs_arguments",
      ...action,
    };
  });
  const issues = [];
  for (const conclusion of normalizedConclusions) {
    if (conclusion.validation.status !== "supported_by_observed_calls") issues.push({ type: "conclusion_evidence", conclusionId: conclusion.id, status: conclusion.validation.status });
  }
  for (const call of evidence.filter(e => e.status === "error" || e.status === "partial")) issues.push({ type: "call_coverage", evidenceId: call.id, status: call.status });
  return {
    schemaVersion: 1,
    replayId: `matrix-diagnosis-${Date.now()}`,
    issueSummary,
    businessFlow: Array.isArray(businessFlow) ? businessFlow : [businessFlow],
    dataFlow: Array.isArray(dataFlow) ? dataFlow : [dataFlow],
    evidence,
    hypotheses: Array.isArray(hypotheses) ? hypotheses : [hypotheses],
    conclusions: normalizedConclusions,
    nextActions: [...inferredNext, ...actions],
    consistencyCheck: { passed: issues.length === 0, issues },
    interpretationRules: [
      "observed 表示工具返回了可读结果，不代表根因已证实。",
      "partial 表示结果受时间、分页、候选或权限范围限制，需要补查。",
      "error 表示本次调用未形成证据，应先修复目标或参数再判断业务结论。",
    ],
    callCount: calls.length,
  };
}

export function summarizeToolResult(result) {
  const data = result?.structuredContent;
  const summary = data?.error?.message || (data?.rows ? `rows=${data.rows.length}` : undefined);
  return { status: resultStatus(result), summary, target: data?.target || data?.selected || null, errorCode: data?.error?.code || null };
}

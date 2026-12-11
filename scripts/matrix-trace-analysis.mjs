// Derive bounded diagnostic views from the returned call tree without assuming that
// nested spans are sequential or that the root span covers the entire request.
const timestamp = value => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

function spanView(span, parent) {
  const start = timestamp(span.startTime);
  const end = timestamp(span.endTime);
  return {
    id: span.id ?? null, parentId: parent?.id ?? span.parentId ?? null,
    segmentId: span.segmentId, spanId: span.spanId,
    serviceCode: span.serviceCode, endpointName: span.endpointName,
    type: span.type, layer: span.layer, component: span.component,
    isError: span.isError === true, startTime: start, endTime: end,
    durationMs: start !== null && end !== null && end >= start ? end - start : null,
  };
}

export function analyzeTrace(data, {detail = 'full', focus, limit = 10} = {}) {
  if (detail === 'full' || data?.found === false) return data;
  const roots = Array.isArray(data?.trace) ? data.trace : [data?.trace];
  const stack = roots.map(span => ({span, parent: null})).reverse();
  const nodes = [];
  const services = new Map();
  let malformedNodes = 0;
  while (stack.length) {
    const {span, parent} = stack.pop();
    if (!span || typeof span !== 'object' || Array.isArray(span)) {
      malformedNodes++;
      continue;
    }
    const view = spanView(span, parent);
    nodes.push({span, view});
    const key = typeof view.serviceCode === 'string' ? view.serviceCode : '(unknown)';
    const stats = services.get(key) ?? {serviceCode: key, spans: 0, errors: 0, maxSpanMs: null};
    stats.spans++;
    if (view.isError) stats.errors++;
    if (view.durationMs !== null) stats.maxSpanMs = Math.max(stats.maxSpanMs ?? 0, view.durationMs);
    services.set(key, stats);
    if (Array.isArray(span.children)) {
      for (let i = span.children.length - 1; i >= 0; i--) stack.push({span: span.children[i], parent: span});
    } else if (span.children != null) malformedNodes++;
  }
  const views = nodes.map(node => node.view);
  const timed = views.filter(view => view.durationMs !== null);
  const errors = views.filter(view => view.isError);
  const slowest = [...timed].sort((a, b) => b.durationMs - a.durationMs);
  const serviceStats = [...services.values()].sort((a, b) => b.errors - a.errors || (b.maxSpanMs ?? 0) - (a.maxSpanMs ?? 0));
  const {trace, ...metadata} = data;
  const summary = {
    spanCount: views.length, errorSpanCount: errors.length, invalidTimingCount: views.length - timed.length,
    observedWindowMs: timed.length ? timed.reduce((v, x) => Math.max(v, x.endTime), -Infinity) - timed.reduce((v, x) => Math.min(v, x.startTime), Infinity) : null,
    errorSpans: errors.slice(0, limit), slowestSpans: slowest.slice(0, limit),
    serviceCount: services.size, services: serviceStats.slice(0, limit),
    omitted: {errorSpans: Math.max(0, errors.length - limit), slowestSpans: Math.max(0, slowest.length - limit), services: Math.max(0, services.size - limit)},
    malformedNodes, timingNote: 'Span durations may overlap or include child calls. Observed window spans the returned timestamps; it is not a summed RPC latency or proven critical path.',
  };
  if (detail === 'summary') return {...metadata, detail, summary};
  const matches = nodes.filter(({view}) => [view.id, view.serviceCode, view.endpointName].some(value => value != null && String(value) === focus));
  const focusedSpans = matches.slice(0, limit).map(({span, view}) => {
    const {children, ...raw} = span;
    return {span: view, raw};
  });
  return {...metadata, detail, summary, focus: {selector: focus, matched: matches.length, returned: focusedSpans.length}, focusedSpans};
}

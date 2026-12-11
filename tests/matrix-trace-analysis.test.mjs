import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeTrace} from '../scripts/matrix-trace-analysis.mjs';

const data = {found: true, traceId: 'synthetic', trace: {
  id: 1, serviceCode: 'gateway', startTime: '1000', endTime: '1001',
  children: [{id: 2, serviceCode: 'order', endpointName: 'fetch', isError: true,
    startTime: '1001', endTime: '30001', logs: [{message: 'example'}], children: [
      {id: 3, serviceCode: 'storage', startTime: '1002', endTime: '20000'},
      {id: 4, serviceCode: 'storage', startTime: 'bad', endTime: '20000'},
    ]}],
}};

test('summary counts all spans and reports observed time instead of summing overlapping calls', () => {
  const result = analyzeTrace(data, {detail:'summary', limit:1});
  assert.equal(result.summary.spanCount, 4);
  assert.equal(result.summary.errorSpanCount, 1);
  assert.equal(result.summary.errorSpans[0].id, 2);
  assert.equal(result.summary.slowestSpans[0].durationMs, 29000);
  assert.equal(result.summary.observedWindowMs, 29001);
  assert.equal(result.summary.invalidTimingCount, 1);
  assert.equal(result.summary.omitted.services, 2);
  assert.equal(result.trace, undefined);
});

test('focused supplies exact selected original details and preserves full / no match behavior', () => {
  const result = analyzeTrace(data, {detail:'focused', focus:'2'});
  assert.equal(result.focus.matched, 1);
  assert.deepEqual(result.focusedSpans[0].raw.logs, [{message:'example'}]);
  assert.equal(result.focusedSpans[0].raw.children, undefined);
  assert.equal(analyzeTrace(data, {detail:'focused', focus:'not-present'}).focus.matched, 0);
  assert.equal(analyzeTrace(data), data);
  const empty = {found:false, trace:null};
  assert.equal(analyzeTrace(empty, {detail:'summary'}), empty);
});

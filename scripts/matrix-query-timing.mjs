import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();
export const elapsedMs = started => Math.round((performance.now() - started) * 10) / 10;

export async function measureQueryStage(field, run) {
  const timings = scope.getStore();
  if (!timings) return run();
  const started = performance.now();
  try {
    return await run();
  } finally {
    timings[field] = Math.round(((timings[field] ?? 0) + elapsedMs(started)) * 10) / 10;
  }
}

export function recordAuthMode(mode) {
  const timings = scope.getStore();
  if (timings) timings.authMode = mode;
}

export async function withQueryTiming(run) {
  const timings = {};
  const result = await scope.run(timings, () => measureQueryStage('handlerMs', run));
  return {...result, _meta: {...result._meta, matrixQueryTiming: timings}};
}

import { AsyncLocalStorage } from 'node:async_hooks';

interface TimingContext {
  started: number;
  stages: Record<string, number>;
  counts: Record<string, number>;
}
const timings = new AsyncLocalStorage<TimingContext>();

export function withRequestTiming<T>(work: () => T): T {
  if (timings.getStore()) return work();
  return timings.run(
    { started: performance.now(), stages: {}, counts: {} },
    work,
  );
}

// Names are fixed by application code; never use account data or query values.
export async function timeStage<T>(
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  const context = timings.getStore();
  if (!context) return work();
  const started = performance.now();
  try {
    return await work();
  } finally {
    context.stages[name] =
      (context.stages[name] ?? 0) + performance.now() - started;
    context.counts[name] = (context.counts[name] ?? 0) + 1;
  }
}

export function requestTiming() {
  const context = timings.getStore();
  if (!context) return undefined;
  return {
    durationMs: Math.round((performance.now() - context.started) * 100) / 100,
    stages: Object.fromEntries(
      Object.entries(context.stages).map(([name, ms]) => [
        name,
        Math.round(ms * 100) / 100,
      ]),
    ),
    counts: { ...context.counts },
  };
}

// Driver events contain only durations here; commands and addresses are not recorded.
export function recordTiming(name: string, durationMs: number) {
  const context = timings.getStore();
  if (!context) return;
  context.stages[name] = (context.stages[name] ?? 0) + durationMs;
  context.counts[name] = (context.counts[name] ?? 0) + 1;
}

import { performance } from 'node:perf_hooks';

export type Metrics = Record<string, number>;

export function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

// min is the one timing that holds up when other work shares the CPU, so compare on it first
export function stats(samples: number[]): {
  min_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
  mean_ms: number;
  n: number;
} {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  return {
    min_ms: round(sorted[0] ?? 0),
    p50_ms: round(pick(0.5)),
    p95_ms: round(pick(0.95)),
    max_ms: round(sorted[sorted.length - 1] ?? 0),
    mean_ms: round(sum / sorted.length),
    n: sorted.length,
  };
}

export function measureSync(warmup: number, iterations: number, fn: () => Metrics | void): Metrics {
  let extra: Metrics = {};
  for (let i = 0; i < warmup; i += 1) fn();
  const samples: number[] = [];
  const cpuStart = process.cpuUsage();
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    const out = fn();
    samples.push(performance.now() - start);
    if (out) extra = out;
  }
  const cpu = process.cpuUsage(cpuStart);
  const cpuMeanMs = round((cpu.user + cpu.system) / 1000 / iterations);
  return { ...stats(samples), cpu_mean_ms: cpuMeanMs, ...extra };
}

export async function measureAsync(warmup: number, iterations: number, fn: () => Promise<Metrics | void>): Promise<Metrics> {
  let extra: Metrics = {};
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples: number[] = [];
  const cpuStart = process.cpuUsage();
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    const out = await fn();
    samples.push(performance.now() - start);
    if (out) extra = out;
  }
  const cpu = process.cpuUsage(cpuStart);
  const cpuMeanMs = round((cpu.user + cpu.system) / 1000 / iterations);
  return { ...stats(samples), cpu_mean_ms: cpuMeanMs, ...extra };
}

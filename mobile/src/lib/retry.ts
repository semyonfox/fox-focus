const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);

export const maxGetAttempts = 3;

export function isIdempotentGet(method: string | undefined, hasBody: boolean): boolean {
  if (hasBody) return false;
  const name = (method ?? "GET").toUpperCase();
  return name === "GET" || name === "HEAD";
}

export function isTransientStatus(status: number): boolean {
  return transientStatuses.has(status);
}

export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const exponential = Math.min(1_600, 200 * 2 ** Math.max(0, attempt - 1));
  return exponential + Math.floor(exponential * 0.25 * Math.min(1, Math.max(0, random())));
}

export type GetFailureKind = "network" | "timeout" | "http" | "aborted";

export function nextGetAttempt(input: {
  method: string | undefined;
  hasBody: boolean;
  attempt: number;
  kind: GetFailureKind;
  status?: number;
  random?: () => number;
}): { retry: false } | { retry: true; delayMs: number } {
  if (input.kind === "aborted" || !isIdempotentGet(input.method, input.hasBody)) return { retry: false };
  if (input.attempt >= maxGetAttempts) return { retry: false };
  if (input.kind === "timeout" && input.attempt >= 2) return { retry: false };
  if (input.kind === "http" && (input.status === undefined || !isTransientStatus(input.status))) return { retry: false };
  return { retry: true, delayMs: retryDelayMs(input.attempt, input.random ?? Math.random) };
}

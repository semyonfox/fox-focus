type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;

let current: ApiFetch = (path, init) => fetch(path, init);
const etagCache = new Map<string, { etag: string; value: unknown }>();

export function setApiFetch(next: ApiFetch): void {
  current = next;
  etagCache.clear();
}

export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return current(path, init);
}

export async function apiFetchCachedJson<T>(
  path: string,
  parse: (value: unknown, response: Response) => T,
  signal?: AbortSignal,
): Promise<T> {
  const hit = etagCache.get(path);
  const res = await current(path, {
    cache: "no-store",
    signal,
    ...(hit ? { headers: { "If-None-Match": hit.etag } } : {}),
  });
  if (res.status === 304 && hit) return hit.value as T;
  const parsed = parse(await res.json(), res);
  const etag = res.headers.get("ETag");
  if (etag) etagCache.set(path, { etag, value: parsed });
  return parsed;
}

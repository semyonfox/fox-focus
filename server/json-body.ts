import type { Context } from 'hono';

// a Response means the body was refused, so the route returns it as is
export async function readJsonBody(c: Context): Promise<unknown> {
  if (!c.req.header('Content-Type')?.startsWith('application/json')) return c.json({ error: 'Expected application/json' }, 415);
  try { return await c.req.json(); } catch { return c.json({ error: 'Invalid JSON' }, 400); }
}

import type { Env, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createAgentMcpHandler } from './agent-mcp.ts';
import { tokenMatches } from './http-perf.ts';
import { createMcpHandler } from './mcp.ts';
import type { Store } from './store.ts';

type McpKeys = {
  ownerToken?: string;
  agentKeys?: ReadonlyMap<string, string>;
};

export function checkMcpKeys({ ownerToken, agentKeys }: McpKeys, others: ReadonlyArray<string | undefined>): void {
  if (ownerToken !== undefined && ownerToken.length < 24) throw new Error('MCP token must have at least 24 characters');
  if (ownerToken !== undefined && others.includes(ownerToken)) {
    throw new Error('The MCP token must differ from the Hermes API token and the workspace password');
  }
  for (const [key, agent] of agentKeys ?? []) {
    if (key === ownerToken || others.includes(key)) throw new Error(`The key for ${agent} must differ from every other token and the workspace password`);
  }
}

// the owner token gets the workspace tools and an agent key gets only its own cards. Neither can answer one
export function mountMcp<E extends Env>(app: Hono<E>, store: Store, options: McpKeys & {
  now: () => Date;
  foxAvailable: boolean;
  kickFox: () => void;
}): void {
  const { ownerToken, agentKeys } = options;
  if (!ownerToken && !agentKeys?.size) return;
  const owner = createMcpHandler(store, options);
  const agents = [...agentKeys ?? []].map(([key, agent]) => ({ key, handler: createAgentMcpHandler(store.questions, agent, options.now) }));
  app.use('/mcp', bodyLimit({ maxSize: 256 * 1024 }));
  app.all('/mcp', async (c) => {
    const authorization = c.req.header('Authorization') ?? '';
    const bearer = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
    const mcp = ownerToken && tokenMatches(bearer, ownerToken)
      ? owner
      : agents.find(({ key }) => tokenMatches(bearer, key))?.handler;
    if (!mcp) return c.json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
    // MCP clients send no Origin; a browser page on another site must not reach this endpoint
    const origin = c.req.header('Origin');
    if (origin) {
      try {
        if (new URL(origin).host !== c.req.header('Host')) return c.json({ error: 'Cross-origin requests are not allowed' }, 403);
      } catch { return c.json({ error: 'Invalid origin' }, 403); }
    }
    if (c.req.method !== 'POST') return c.body(null, 405, { Allow: 'POST' });
    if (!c.req.header('Content-Type')?.startsWith('application/json')) return c.json({ error: 'Expected application/json' }, 415);
    let body: unknown;
    try { body = await c.req.json(); } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }
    const replies = (Array.isArray(body) ? body : [body]).map(message => mcp.handle(message)).filter(reply => reply !== null);
    if (!replies.length) return c.body(null, 202);
    c.header('Cache-Control', 'no-store');
    return c.json(Array.isArray(body) ? replies : replies[0]);
  });
}

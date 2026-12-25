import { isRecord } from '../src/model.ts';
import { JOB_MESSAGE_LIMIT } from '../src/row-model.ts';

// keep MCP stateless and tools-only. Streamable HTTP returns JSON here without opening an SSE stream
// ADR-0004
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

export type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
};

export class ToolError extends Error {}

export function argString(args: Record<string, unknown>, name: string, maximum = JOB_MESSAGE_LIMIT): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim()) throw new ToolError(`${name} is required.`);
  if (value.length > maximum) throw new ToolError(`${name} is longer than ${maximum} characters.`);
  return value.trim();
}

type ToolServer = {
  tools: readonly Tool[];
  instructions: string;
  callTool: (name: string, args: Record<string, unknown>) => unknown;
};

export function createRpcHandler(server: ToolServer) {
  function handle(message: unknown): Record<string, unknown> | null {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    }
    const hasId = typeof message.id === 'string' || typeof message.id === 'number';
    if (!hasId) return null;
    const id = message.id;
    const params = isRecord(message.params) ? message.params : {};
    const result = (value: unknown) => ({ jsonrpc: '2.0', id, result: value });
    switch (message.method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return result({
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'fox-focus', version: '1.0.0' },
          instructions: server.instructions,
        });
      }
      case 'ping':
        return result({});
      case 'tools/list':
        return result({
          tools: server.tools.map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false },
          })),
        });
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = isRecord(params.arguments) ? params.arguments : {};
        try {
          const value = server.callTool(name, args);
          return result({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
        } catch (error) {
          if (error instanceof ToolError) return result({ content: [{ type: 'text', text: error.message }], isError: true });
          throw error;
        }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  }

  return { handle };
}

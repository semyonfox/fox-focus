import type Anthropic from '@anthropic-ai/sdk';
import { isRecord } from '../src/model.ts';
import type { JobMessageRow } from './row-store.ts';

type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;

type Block = Record<string, unknown> & { type: string };
type BlockChecks = Partial<Record<BetaContentBlockParam['type'], (block: Block) => boolean>>;

function isBlock(value: unknown): value is Block {
  return isRecord(value) && typeof value.type === 'string';
}

export function blocks(message: JobMessageRow): Block[] {
  return message.content.filter(isBlock);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function isText(block: Block): boolean {
  return typeof block.text === 'string' &&
    (isAbsent(block.citations) || (Array.isArray(block.citations) && block.citations.length === 0));
}

function isToolCaller(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return value.type === 'direct' ||
    ((value.type === 'code_execution_20250825' || value.type === 'code_execution_20260120') && typeof value.tool_id === 'string');
}

function isToolsetName(value: unknown): boolean {
  return isAbsent(value) || typeof value === 'string';
}

function isModelInfo(value: unknown): boolean {
  return isRecord(value) && typeof value.model === 'string';
}

// only what the worker's own tools and betas can produce. Enabling another needs its block added here
const userChecks = new Map(Object.entries({
  text: isText,
  tool_result: block => typeof block.tool_use_id === 'string' && isToolsetName(block.toolset_name) &&
    (block.content === undefined || typeof block.content === 'string') &&
    (block.is_error === undefined || typeof block.is_error === 'boolean'),
} satisfies BlockChecks));

const assistantChecks = new Map(Object.entries({
  text: isText,
  thinking: block => typeof block.thinking === 'string' && typeof block.signature === 'string',
  redacted_thinking: block => typeof block.data === 'string',
  tool_use: block => typeof block.id === 'string' && typeof block.name === 'string' && isRecord(block.input) &&
    isToolCaller(block.caller) && isToolsetName(block.toolset_name),
  fallback: block => isModelInfo(block.from) && isModelInfo(block.to),
} satisfies BlockChecks));

function isReplayable(role: JobMessageRow['role'], value: unknown): value is BetaContentBlockParam {
  return isBlock(value) && (role === 'user' ? userChecks : assistantChecks).get(value.type)?.(value) === true;
}

export function toMessageParams(messages: JobMessageRow[]): BetaMessageParam[] {
  return messages.flatMap(message => {
    const content = message.content.filter(block => isReplayable(message.role, block));
    if (content.length !== message.content.length) throw new Error(`Job message ${message.seq} cannot be replayed`);
    // a refusal can store an empty turn, which the API rejects in the middle of a conversation
    return content.length ? [{ role: message.role, content }] : [];
  });
}

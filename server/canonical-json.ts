import { createHash } from 'node:crypto';
import type { ReplyEnvelope } from '../src/row-model.ts';

function writeCanonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (Number.isFinite(value)) return String(value);
    throw new TypeError('Value cannot be encoded as canonical JSON');
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    let out = '[';
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ',';
      out += writeCanonicalJson(value[i]);
    }
    return `${out}]`;
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    let out = '{';
    let first = true;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const item = record[key];
      if (item === undefined) continue;
      if (!first) out += ',';
      first = false;
      out += `${JSON.stringify(key)}:${writeCanonicalJson(item)}`;
    }
    return `${out}}`;
  }
  throw new TypeError('Value cannot be encoded as canonical JSON');
}

export function canonicalJson(value: unknown): string {
  return writeCanonicalJson(value);
}

export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('base64url');
}

export function emailSendPayloadHash(input: {
  inboxId: string;
  draftId: string;
  reply: ReplyEnvelope;
}): string {
  return canonicalHash({ schema: 'fox-focus-email-send-v1', ...input });
}

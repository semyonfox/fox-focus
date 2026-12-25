import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentQuestion } from '../src/agent-questions.ts';
import { parseAgentKeys } from './agent-mcp.ts';
import { OPEN_CARD_LIMIT } from './agent-questions.ts';
import { createApp } from './app.ts';
import { openStore } from './store.ts';

const password = 'test-only-password-at-least-24-characters';
const ownerToken = 'mcp-test-token-at-least-24-characters-long';
const hermesToken = 'hermes-test-token-at-least-24-characters';
const builderKey = 'builder-key-at-least-24-characters-long';
const writerKey = 'writer-key-at-least-24-characters-long';
const basic = `Basic ${Buffer.from(`fox:${password}`).toString('base64')}`;
const card = { question: 'Merge PR 12 at abc123 into main?', pick: 'yes', reason: 'Checks are green.' };

type Reply = { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> };

function setup() {
  const store = openStore(':memory:');
  const app = createApp(store, password, undefined, undefined, {
    now: () => new Date('2026-12-25T10:00:00.000Z'),
    mcpToken: ownerToken,
    taskStatusToken: hermesToken,
    agentKeys: parseAgentKeys(`# test agents\nbuilder ${builderKey}\nwriter ${writerKey}\n`),
  });
  async function rpc(key: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    return (await response.json() as { result: Record<string, unknown> }).result;
  }
  const call = async (key: string, name: string, args: Record<string, unknown>) =>
    await rpc(key, 'tools/call', { name, arguments: args }) as unknown as Reply;
  const ask = async (key: string, args: Record<string, unknown> = card) => String((await call(key, 'ask_yes_no', args)).structuredContent?.card);
  const read = async (key: string, id: string) => (await call(key, 'read_answer', { card: id })).structuredContent;
  const answer = (id: string, body: unknown, authorization = basic) => app.request(`/api/v1/questions/${id}/answer`, {
    method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const rows = async () => (await (await app.request('/api/v1/rows', { headers: { authorization: basic } })).json() as { questions: AgentQuestion[] }).questions;
  return { store, app, rpc, call, ask, read, answer, rows };
}

test('an answer reaches the agent that asked, with its exact question, and only once', async () => {
  const { store, ask, read, answer, rows } = setup();
  try {
    const id = await ask(builderKey);
    assert.equal((await read(builderKey, id))?.state, 'waiting');
    assert.equal((await answer(id, { answer: 'yes', note: ' after lunch ' })).status, 200);
    assert.deepEqual(await read(builderKey, id), {
      state: 'answered', question: card.question, answer: 'yes', note: 'after lunch', answered_at: '2026-12-25T10:00:00.000Z',
    });
    const again = await read(builderKey, id);
    assert.equal(again?.state, 'used');
    assert.equal(again?.answer, undefined);
    const [shown] = await rows();
    assert.equal(shown?.note, 'after lunch');
    assert.notEqual(shown?.usedAt, null);
  } finally { store.close(); }
});

test('only an agent key can post, and only the owner session can answer', async () => {
  const { store, app, rpc, call, ask, answer, rows } = setup();
  try {
    const id = await ask(builderKey);
    const names = async (key: string) => ((await rpc(key, 'tools/list', {})).tools as Array<{ name: string }>).map(tool => tool.name);
    assert.deepEqual(await names(builderKey), ['ask_yes_no', 'read_answer']);
    assert.ok(!(await names(ownerToken)).some(name => name === 'ask_yes_no' || name === 'read_answer'));
    assert.equal((await call(ownerToken, 'ask_yes_no', card)).isError, true);
    assert.equal((await call(builderKey, 'list_tasks', {})).isError, true);
    // one agent cannot read another agent's card
    assert.equal((await call(writerKey, 'read_answer', { card: id })).isError, true);
    for (const key of [builderKey, ownerToken, hermesToken]) {
      assert.equal((await answer(id, { answer: 'yes', note: null }, `Bearer ${key}`)).status, 401);
      assert.equal((await app.request('/api/v1/rows', { headers: { authorization: `Bearer ${key}` } })).status, 401);
    }
    assert.equal((await rows())[0]?.answer, null);
  } finally { store.close(); }
});

test('a reworded question is a new card and the old one can no longer be answered', async () => {
  const { store, call, ask, answer, rows } = setup();
  try {
    const first = await ask(builderKey);
    assert.equal(await ask(builderKey), first);
    assert.equal((await call(writerKey, 'ask_yes_no', { ...card, replaces: first })).isError, true);
    const second = await ask(builderKey, { ...card, question: 'Merge PR 12 at def456 into main?', replaces: first });
    assert.notEqual(second, first);
    assert.equal((await answer(first, { answer: 'yes', note: null })).status, 409);
    assert.deepEqual((await rows()).map(question => question.id), [second]);
    assert.equal((await answer(second, { answer: 'no', note: null })).status, 200);
    assert.equal((await answer(second, { answer: 'no', note: null })).status, 200);
    assert.equal((await answer(second, { answer: 'yes', note: null })).status, 409);
    assert.equal((await rows())[0]?.answer, 'no');
    assert.equal((await call(builderKey, 'ask_yes_no', { ...card, replaces: second })).isError, true);
  } finally { store.close(); }
});

test('open cards are limited per agent and an answer frees a slot', async () => {
  const { store, call, ask, answer } = setup();
  try {
    const ids: string[] = [];
    for (let index = 0; index < OPEN_CARD_LIMIT; index += 1) ids.push(await ask(builderKey, { ...card, question: `Question ${index}?` }));
    assert.equal((await call(builderKey, 'ask_yes_no', card)).isError, true);
    assert.equal((await call(writerKey, 'ask_yes_no', card)).isError, undefined);
    assert.equal((await answer(ids[0]!, { answer: 'no', note: null })).status, 200);
    assert.equal((await call(builderKey, 'ask_yes_no', card)).isError, undefined);
  } finally { store.close(); }
});

test('cards refuse hidden characters and bad key files stop the server', async () => {
  const { store, call } = setup();
  try {
    assert.equal((await call(builderKey, 'ask_yes_no', { ...card, question: 'Keep \u202Ethe data?' })).isError, true);
    assert.throws(() => parseAgentKeys(''));
    assert.throws(() => parseAgentKeys('builder short'));
    assert.throws(() => parseAgentKeys(`builder ${builderKey}\nwriter ${builderKey}`));
    assert.throws(() => createApp(store, password, undefined, undefined, { mcpToken: ownerToken, agentKeys: new Map([[ownerToken, 'builder']]) }));
  } finally { store.close(); }
});

import { isYesNo, QUESTION_LIMIT, REASON_LIMIT } from '../src/agent-questions.ts';
import { OPEN_CARD_LIMIT, type AgentQuestionStore } from './agent-questions.ts';
import { argString, createRpcHandler, ToolError, type Tool } from './mcp-rpc.ts';

const KEY_LENGTH = 24;

// one "name key" pair per line. The name goes on every card, so an agent cannot post as another
export function parseAgentKeys(text: string): Map<string, string> {
  const agents = new Map<string, string>();
  const names = new Set<string>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [name, key, extra] = line.split(/\s+/);
    if (!name || !key || extra !== undefined || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) {
      throw new Error(`Agent keys line ${index + 1} must be a lowercase name and a key`);
    }
    if (key.length < KEY_LENGTH) throw new Error(`Agent keys line ${index + 1} needs a key of at least ${KEY_LENGTH} characters`);
    if (names.has(name) || agents.has(key)) throw new Error(`Agent keys line ${index + 1} repeats a name or key`);
    names.add(name);
    agents.set(key, name);
  }
  if (!agents.size) throw new Error('Agent keys file has no agents');
  return agents;
}

const AGENT_TOOLS: Tool[] = [
  {
    name: 'ask_yes_no', readOnly: false,
    description: `Put one yes or no question in Semyon's Inbox and get a card id. Name the exact thing a Yes allows, because that text is all it allows. The text cannot change after posting: to reword it, post a new card with "replaces". You can have ${OPEN_CARD_LIMIT} open cards.`,
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', maxLength: QUESTION_LIMIT, description: 'The full question, naming the exact action, target and version.' },
        pick: { type: 'string', enum: ['yes', 'no'], description: 'What you would answer.' },
        reason: { type: 'string', maxLength: REASON_LIMIT, description: 'Why, in a sentence or two.' },
        replaces: { type: 'string', description: 'Id of your own open card that this one replaces.' },
      },
      required: ['question', 'pick', 'reason'], additionalProperties: false,
    },
  },
  {
    name: 'read_answer', readOnly: false,
    description: 'Read the answer to one of your cards. An answer is handed over once and covers only the question returned with it. Follow the note if there is one.',
    inputSchema: { type: 'object', properties: { card: { type: 'string' } }, required: ['card'], additionalProperties: false },
  },
];

function cardText(args: Record<string, unknown>, name: string, maximum: number): string {
  const text = argString(args, name, maximum);
  // hidden or direction-changing characters could make a card read differently from what it says
  if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(text)) {
    throw new ToolError(`${name} has hidden or control characters. Use plain text.`);
  }
  return text;
}

export function createAgentMcpHandler(questions: AgentQuestionStore, agent: string, now: () => Date) {
  function callTool(name: string, args: Record<string, unknown>): unknown {
    const at = now().toISOString();
    switch (name) {
      case 'ask_yes_no': {
        if (!isYesNo(args.pick)) throw new ToolError('pick must be "yes" or "no".');
        const result = questions.ask(agent, {
          question: cardText(args, 'question', QUESTION_LIMIT),
          pick: args.pick,
          reason: cardText(args, 'reason', REASON_LIMIT),
          replaces: args.replaces === undefined ? null : argString(args, 'replaces', 100),
        }, at);
        if (result.outcome === 'too_many') {
          throw new ToolError(`You already have ${OPEN_CARD_LIMIT} open cards. Wait for an answer or replace one.`);
        }
        if (result.outcome === 'cannot_replace') {
          throw new ToolError('That card is not one of your open cards. If it has been answered, read the answer first.');
        }
        return { card: result.card.id, state: 'waiting', already_open: result.outcome === 'already_open' };
      }
      case 'read_answer': {
        const result = questions.collect(agent, argString(args, 'card', 100), at);
        if (result.outcome === 'not_found') throw new ToolError('You have no card with that id.');
        const { card } = result;
        if (result.outcome === 'answered') {
          return { state: 'answered', question: card.question, answer: card.answer, note: card.note, answered_at: card.answeredAt };
        }
        if (result.outcome === 'used') {
          return { state: 'used', question: card.question, used_at: card.usedAt, message: 'This answer was already handed over. Post a new card if you need another.' };
        }
        return { state: result.outcome, question: card.question };
      }
      default:
        throw new ToolError(`Unknown tool ${name}.`);
    }
  }

  return createRpcHandler({
    tools: AGENT_TOOLS,
    instructions: 'Ask Semyon yes or no questions. He answers in Fox Focus, usually on his phone. Nothing here can answer for him.',
    callTool,
  });
}

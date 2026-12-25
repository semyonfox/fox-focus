# Yes or no cards from agents

An agent can put a yes or no question at the top of the Inbox and read your answer. Give each agent its own key in one file, a lowercase name and a key per line:

```text
# openssl rand -hex 32 makes a key
release-agent 3f0c...
notes-agent 9be1...
```

Mount it with `AGENT_KEYS_FILE_HOST=/absolute/private/agent-keys` and restart. The agent connects to the same `/mcp` address with `Authorization: Bearer <its key>`. Its name goes on every card, so it cannot post as another agent. Delete a line and restart to stop that agent.

| Who | Post a card | Read cards | Answer |
| --- | --- | --- | --- |
| You, signed in on the web or phone app | No | All of them | Yes |
| An agent with its own key | Yes, up to 5 open | Only its own | No |
| The owner `/mcp` token | No | No | No |
| Hermes and Fox | No | No | No |

Signed in means the workspace password or a device remembered with it. A program that can read `/data/workspace-password` can sign in as you, so keep that file away from agents.

- `ask_yes_no` posts the question, the agent's pick and its reason. The text cannot change afterwards. `replaces` withdraws one of the agent's own open cards and posts new wording in its place.
- `read_answer` returns `waiting`, `withdrawn`, `used` or the answer with the exact question and note. An answer is handed over once. If that response is lost, the agent has to ask again.
- A Yes records your answer to that text. It does not make Fox Focus do anything.

Cards live in one new table, `agent_questions`, and are never deleted. An older release ignores the table, so rolling back needs no database change.

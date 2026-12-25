import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectBoards } from '../src/task-boards.ts';

test('project boards group Todoist sections, Linear states and local tasks', () => {
  const boards = projectBoards({
    places: [
      { provider: 'todoist', externalId: 'a', containerId: 'p', containerName: 'Personal', sectionName: 'Errands' },
      { provider: 'todoist', externalId: 'b', containerId: 'p', containerName: 'Personal', sectionName: null },
      { provider: 'google', externalId: 'g', containerId: 'w', containerName: 'Work list', sectionName: null },
    ],
    tasks: [
      { id: '1', provider: 'todoist', externalId: 'a', title: 'Milk', detail: 'Today', done: false, overdue: false, area: 'Personal', canToggle: true },
      { id: '2', provider: 'todoist', externalId: 'b', title: 'Call', detail: '', done: false, overdue: false, area: 'Personal', canToggle: true },
      { id: '3', provider: 'google', externalId: 'g', title: 'Invoice', detail: 'Fri', done: false, overdue: true, area: 'Work', canToggle: true },
      { id: 'new', provider: 'todoist', externalId: null, listId: 'p', title: 'Not synced yet', detail: '', done: false, overdue: false, area: 'Inbox', canToggle: false },
      { id: '4', provider: 'fox', externalId: null, title: 'Note', detail: '', done: false, overdue: false, area: 'Admin', canToggle: false },
    ],
    imports: [
      { provider: 'linear', externalId: 'FOX-1', title: 'Fix login', detail: 'FOX-1', done: false, overdue: false, project: 'Fox Focus', column: 'In Progress', href: 'https://linear.app/fox/issue/FOX-1' },
      { provider: 'linear', externalId: 'FOX-2', title: 'Boards', detail: 'FOX-2', done: false, overdue: false, project: 'Fox Focus', column: 'Todo', href: null },
    ],
    hermes: [
      { id: 'h', title: 'Old card', detail: 'personal-tasks', done: false, column: 'todo' },
    ],
  });

  assert.deepEqual(boards.map(board => [board.source, board.name, board.columns.map(column => [column.name, column.cards.map(card => card.title)])]), [
    ['Todoist', 'Personal', [['Tasks', ['Call', 'Not synced yet']], ['Errands', ['Milk']]]],
    ['Linear', 'Fox Focus', [['In Progress', ['Fix login']], ['Todo', ['Boards']]]],
    ['Google', 'Work list', [['Tasks', ['Invoice']]]],
    ['Fox Focus', 'Admin', [['Tasks', ['Note']]]],
    ['Hermes', 'Hermes', [['todo', ['Old card']]]],
  ]);
  const invoice = boards[2]?.columns[0]?.cards[0];
  assert.equal(invoice?.overdue, true);
  assert.equal(invoice?.canToggle, true);
  assert.equal(boards[1]?.columns[0]?.cards[0]?.href, 'https://linear.app/fox/issue/FOX-1');
});

test('open cards stay above done cards even when the done title sorts first', () => {
  const boards = projectBoards({
    places: [],
    tasks: [
      { id: 'done', provider: 'todoist', externalId: null, title: 'Alpha', detail: '', done: true, overdue: false, area: 'Personal', canToggle: true },
      { id: 'open', provider: 'todoist', externalId: null, title: 'Zulu', detail: '', done: false, overdue: false, area: 'Personal', canToggle: true },
    ],
    imports: [
      { provider: 'microsoft', externalId: 'ms-1', title: '  ', detail: '', done: false, overdue: false, project: '   ', column: '   ', href: null },
    ],
    hermes: [
      { id: 'done-card', title: 'Done', detail: '', done: true, column: 'done' },
      { id: 'triage', title: 'Triage', detail: '', done: false, column: 'triage' },
      { id: 'review', title: 'Review', detail: '', done: false, column: 'review' },
    ],
  });
  assert.deepEqual(boards.map(board => [board.source, board.name, board.columns.map(column => column.name)]), [
    ['Todoist', 'Personal', ['Tasks']],
    ['Microsoft', 'Untitled', ['Tasks']],
    ['Hermes', 'Hermes', ['triage', 'review', 'done']],
  ]);
  assert.deepEqual(boards[0]?.columns[0]?.cards.map(card => card.title), ['Zulu', 'Alpha']);
});

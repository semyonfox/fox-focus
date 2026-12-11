import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectBoards } from '../src/task-boards.ts';

test('project boards group Todoist sections, Linear states and local tasks', () => {
  const boards = projectBoards({
    places: [
      { provider: 'todoist', externalId: 'a', containerName: 'Personal', sectionName: 'Errands' },
      { provider: 'todoist', externalId: 'b', containerName: 'Personal', sectionName: null },
      { provider: 'google', externalId: 'g', containerName: 'Work list', sectionName: null },
    ],
    tasks: [
      { id: '1', provider: 'todoist', externalId: 'a', title: 'Milk', detail: 'Today', done: false, overdue: false, area: 'Personal', canToggle: true },
      { id: '2', provider: 'todoist', externalId: 'b', title: 'Call', detail: '', done: false, overdue: false, area: 'Personal', canToggle: true },
      { id: '3', provider: 'google', externalId: 'g', title: 'Invoice', detail: 'Fri', done: false, overdue: true, area: 'Work', canToggle: true },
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
    ['Todoist', 'Personal', [['Tasks', ['Call']], ['Errands', ['Milk']]]],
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

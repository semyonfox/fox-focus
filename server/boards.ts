import type { LinearStore } from './linear-sync.ts';
import type { TodoistStore } from './todoist-store.ts';

type BoardCard = {
  source: 'todoist' | 'linear';
  id: string;
  title: string;
  due_on: string | null;
  // 1 is the most urgent on both boards, null means no priority
  priority: 1 | 2 | 3 | 4 | null;
  labels: string[];
  url: string | null;
};

type Board = { source: 'todoist' | 'linear'; name: string; columns: Array<{ name: string; cards: BoardCard[] }> };

function group<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...groups.get(key(item)) ?? [], item]);
  return groups;
}

// Todoist projects with their sections, and Linear projects or teams with their workflow states, as kanban boards
export function readBoards(stores: { todoist: TodoistStore; linear: LinearStore }, source?: 'todoist' | 'linear'): Board[] {
  const boards: Board[] = [];
  if (source !== 'linear') {
    const open = stores.todoist.listTasks().filter(task => !task.completedAt);
    for (const [name, tasks] of group(open, task => task.projectName)) {
      boards.push({
        source: 'todoist', name,
        columns: [...group(tasks, task => task.sectionName ?? '(no section)')].map(([column, cards]) => ({
          name: column,
          cards: cards.map(task => ({
            source: 'todoist', id: task.id, title: task.content, due_on: task.dueOn,
            priority: task.priority === 1 ? null : (5 - task.priority) as 1 | 2 | 3, labels: task.labels, url: null,
          })),
        })),
      });
    }
  }
  if (source !== 'todoist') {
    for (const [name, issues] of group(stores.linear.issues(), issue => issue.projectName ?? issue.teamName)) {
      boards.push({
        source: 'linear', name,
        columns: [...group(issues, issue => issue.stateName)].map(([column, cards]) => ({
          name: column,
          cards: cards.map(issue => ({
            source: 'linear', id: issue.identifier, title: issue.title, due_on: issue.dueOn,
            priority: issue.priority === 0 ? null : issue.priority, url: issue.url,
            labels: issue.cycleName ? [...issue.labels, issue.cycleName] : issue.labels,
          })),
        })),
      });
    }
  }
  return boards;
}

export function searchBoards(boards: readonly Board[], query: string) {
  const needle = query.trim().toLocaleLowerCase();
  return boards.flatMap(board => board.columns.flatMap(column => column.cards
    .filter(card => `${card.id} ${card.title} ${card.labels.join(' ')}`.toLocaleLowerCase().includes(needle))
    .map(card => ({ ...card, board: board.name, column: column.name }))));
}

import type { LinearIssue } from './linear.ts';
import type { StoredTodoistTask } from './todoist-store.ts';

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

type BoardStores = {
  todoist: { listTasks(): readonly StoredTodoistTask[] };
  linear: { issues(): readonly LinearIssue[] };
};

function pushInto<T>(groups: Map<string, T[]>, key: string, item: T): void {
  const existing = groups.get(key);
  if (existing) existing.push(item);
  else groups.set(key, [item]);
}

function columnsOf(groups: Map<string, BoardCard[]>): Board['columns'] {
  const columns: Board['columns'] = [];
  for (const [name, cards] of groups) columns.push({ name, cards });
  return columns;
}

function todoistPriority(priority: StoredTodoistTask['priority']): BoardCard['priority'] {
  if (priority === 4) return 1;
  if (priority === 3) return 2;
  if (priority === 2) return 3;
  return null;
}

function linearPriority(priority: LinearIssue['priority']): BoardCard['priority'] {
  if (priority === 1 || priority === 2 || priority === 3 || priority === 4) return priority;
  return null;
}

function todoistCard(task: StoredTodoistTask): BoardCard {
  return {
    source: 'todoist', id: task.id, title: task.content, due_on: task.dueOn,
    priority: todoistPriority(task.priority), labels: task.labels, url: null,
  };
}

function linearCard(issue: LinearIssue): BoardCard {
  return {
    source: 'linear', id: issue.identifier, title: issue.title, due_on: issue.dueOn,
    priority: linearPriority(issue.priority), url: issue.url,
    labels: issue.cycleName ? [...issue.labels, issue.cycleName] : issue.labels,
  };
}

function boardMaps(stores: BoardStores, source?: 'todoist' | 'linear'): Board[] {
  const boards: Board[] = [];
  if (source !== 'linear') {
    const byProject = new Map<string, Map<string, BoardCard[]>>();
    for (const task of stores.todoist.listTasks()) {
      if (task.completedAt) continue;
      let columns = byProject.get(task.projectName);
      if (!columns) {
        columns = new Map();
        byProject.set(task.projectName, columns);
      }
      pushInto(columns, task.sectionName ?? '(no section)', todoistCard(task));
    }
    for (const [name, columns] of byProject) boards.push({ source: 'todoist', name, columns: columnsOf(columns) });
  }
  if (source !== 'todoist') {
    const byName = new Map<string, Map<string, BoardCard[]>>();
    for (const issue of stores.linear.issues()) {
      const name = issue.projectName ?? issue.teamName;
      let columns = byName.get(name);
      if (!columns) {
        columns = new Map();
        byName.set(name, columns);
      }
      pushInto(columns, issue.stateName, linearCard(issue));
    }
    for (const [name, columns] of byName) boards.push({ source: 'linear', name, columns: columnsOf(columns) });
  }
  return boards;
}

// Todoist projects with their sections, and Linear projects or teams with their workflow states, as kanban boards
export function readBoards(stores: BoardStores, source?: 'todoist' | 'linear'): Board[] {
  return boardMaps(stores, source);
}

type BoardHit = BoardCard & { board: string; column: string };

export function searchBoards(boards: readonly Board[], query: string): BoardHit[] {
  const needle = query.trim().toLocaleLowerCase();
  const results: BoardHit[] = [];
  for (const board of boards) {
    for (const column of board.columns) {
      for (const card of column.cards) {
        if (`${card.id} ${card.title} ${card.labels.join(' ')}`.toLocaleLowerCase().includes(needle)) {
          results.push({ ...card, board: board.name, column: column.name });
        }
      }
    }
  }
  return results;
}

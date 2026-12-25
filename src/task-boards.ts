import type { ImportedRecord } from "./integration-model.ts";

export type BoardTask = {
  id: string;
  provider: "todoist" | "google" | "fox";
  externalId: string | null;
  // places a task its provider has not listed yet beside the others in the same project
  listId?: string | null;
  title: string;
  detail: string;
  done: boolean;
  overdue: boolean;
  area: string;
  canToggle: boolean;
};

export type BoardImport = {
  provider: "linear" | "microsoft";
  externalId: string;
  title: string;
  detail: string;
  done: boolean;
  overdue: boolean;
  project: string;
  column: string;
  href: string | null;
};

export type BoardHermes = {
  id: string;
  title: string;
  detail: string;
  done: boolean;
  column: string;
};

export type BoardCard = {
  key: string;
  title: string;
  detail: string;
  done: boolean;
  overdue: boolean;
  canToggle: boolean;
  taskId: string | null;
  hermesId: string | null;
  href: string | null;
};

export type ProjectBoard = {
  id: string;
  source: string;
  name: string;
  columns: { name: string; cards: BoardCard[] }[];
};

const openColumn = "Tasks";
const hermesRank = new Map(["triage", "todo", "scheduled", "ready", "running", "blocked", "review", "done"].map((status, index) => [status, index]));
const sourceRankMap = new Map(["Todoist", "Linear", "Google", "Microsoft", "Fox Focus", "Hermes"].map((source, index) => [source, index]));
const titleCollator = new Intl.Collator(undefined, { sensitivity: "variant" });

function placeKey(provider: string, externalId: string) {
  return `${provider}\u0000${externalId}`;
}

function sourceRank(source: string) {
  return sourceRankMap.get(source) ?? sourceRankMap.size;
}

export function projectBoards(input: {
  places: readonly Pick<ImportedRecord, "provider" | "externalId" | "containerId" | "containerName" | "sectionName">[];
  tasks: readonly BoardTask[];
  imports: readonly BoardImport[];
  hermes: readonly BoardHermes[];
}): ProjectBoard[] {
  const places = new Map<string, { project: string; column: string }>();
  const projects = new Map<string, string>();
  for (let i = 0; i < input.places.length; i += 1) {
    const record = input.places[i]!;
    const project = record.containerName.trim() || "Untitled";
    projects.set(placeKey(record.provider, record.containerId), project);
    places.set(placeKey(record.provider, record.externalId), {
      project,
      column: record.sectionName?.trim() || openColumn,
    });
  }

  const boards = new Map<string, { source: string; name: string; columns: Map<string, BoardCard[]> }>();
  function addCard(source: string, project: string, column: string, card: BoardCard) {
    const id = `${source}\u0000${project}`;
    let board = boards.get(id);
    if (!board) {
      board = { source, name: project, columns: new Map<string, BoardCard[]>() };
      boards.set(id, board);
    }
    let list = board.columns.get(column);
    if (!list) {
      list = [];
      board.columns.set(column, list);
    }
    list.push(card);
  }

  for (let i = 0; i < input.tasks.length; i += 1) {
    const task = input.tasks[i]!;
    const place = task.externalId ? places.get(placeKey(task.provider, task.externalId)) : undefined;
    const source = task.provider === "todoist" ? "Todoist" : task.provider === "google" ? "Google" : "Fox Focus";
    const project = place?.project ?? (task.listId ? projects.get(placeKey(task.provider, task.listId)) : undefined);
    addCard(source, project ?? task.area, place?.column ?? openColumn, {
      key: `task:${task.id}`, title: task.title, detail: task.detail, done: task.done, overdue: task.overdue,
      canToggle: task.canToggle, taskId: task.id, hermesId: null, href: null,
    });
  }
  for (let i = 0; i < input.imports.length; i += 1) {
    const item = input.imports[i]!;
    addCard(
      item.provider === "linear" ? "Linear" : "Microsoft",
      item.project.trim() || "Untitled",
      item.column.trim() || openColumn,
      {
        key: `${item.provider}:${item.externalId}`, title: item.title, detail: item.detail, done: item.done,
        overdue: item.overdue, canToggle: false, taskId: null, hermesId: null, href: item.href,
      },
    );
  }
  for (let i = 0; i < input.hermes.length; i += 1) {
    const task = input.hermes[i]!;
    addCard("Hermes", "Hermes", task.column, {
      key: `hermes:${task.id}`, title: task.title, detail: task.detail, done: task.done, overdue: false,
      canToggle: false, taskId: null, hermesId: task.id, href: null,
    });
  }

  const out: ProjectBoard[] = [];
  for (const [id, board] of boards.entries()) {
    const columns = [...board.columns.entries()]
      .sort((first, second) => {
        if (board.source === "Hermes") {
          return (hermesRank.get(first[0]) ?? hermesRank.size) - (hermesRank.get(second[0]) ?? hermesRank.size);
        }
        return Number(second[0] === openColumn) - Number(first[0] === openColumn);
      })
      .map(([name, cards]) => {
        cards.sort((first, second) => Number(first.done) - Number(second.done) || titleCollator.compare(first.title, second.title));
        return { name, cards };
      });
    out.push({ id, source: board.source, name: board.name, columns });
  }
  return out.sort((first, second) => sourceRank(first.source) - sourceRank(second.source) || titleCollator.compare(first.name, second.name));
}

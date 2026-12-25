import type { AssistantTab } from "./assistants-page.tsx";
import type { CalendarMode } from "./calendar.tsx";
import type { Command } from "./command-search.ts";
import { connectionSections, type ConnectionSection } from "./connection-sections.ts";
import { taskFilters, taskSorts, type TaskFilter, type TaskSort } from "./model.ts";
import type { AssistantId, AssistantInfo } from "./row-model.ts";
import { taskFilterLabel, taskSortLabel } from "./task-sources.ts";
import type { WorkspaceView } from "./workspace-view.ts";

type InboxView = "review" | "automation" | "history" | "threads";

type PaletteApp<Category extends string, Source extends string> = {
  /** null in the sample-data mode, which has no server features */
  assistants: AssistantInfo[] | null;
  tasks: Array<{ id: string; title: string }>;
  questions: Array<{ id: string; question: string }>;
  categories: Array<{ id: Category; label: string }>;
  sources: Array<{ id: Source; label: string }>;
  themeTarget: string;
  openView: (view: WorkspaceView) => void;
  openTask: (id: string) => void;
  addTask: () => void;
  addBlock: () => void;
  ask: (assistant: AssistantId) => void;
  openReminders: () => void;
  openConnections: (section?: ConnectionSection) => void;
  toggleTheme: () => void;
  showTasks: (change: { filter?: TaskFilter; category?: Category; source?: Source; sort?: TaskSort; layout?: "list" | "board" }) => void;
  searchTasks: () => void;
  showCalendar: (mode: CalendarMode) => void;
  showInbox: (view: InboxView) => void;
  showThreads: (change: { board?: boolean; assistant?: AssistantId | "all" }) => void;
  showQuestions: (id?: string) => void;
  showAssistant: (assistant: AssistantId, tab: AssistantTab) => void;
};

// a view or tab added to these types fails the type check until it can be found here
export const paletteViews: Record<WorkspaceView, { name: string; examples: string[] }> = {
  today: { name: "Today", examples: ["home", "what's next", "my day", "briefing", "overview"] },
  agenda: { name: "Calendar", examples: ["agenda", "schedule", "events", "meetings", "timetable"] },
  tasks: { name: "Tasks", examples: ["to do list", "todos", "things to do", "chores"] },
  review: { name: "Inbox", examples: ["emails", "messages", "needs review", "things waiting for me"] },
  assistants: { name: "Assistants", examples: ["AI", "bots", "my team", "chat"] },
};
const calendarModes: Record<CalendarMode, string[]> = {
  day: ["one day", "hour by hour"],
  week: ["this week", "seven days"],
  month: ["whole month", "month grid"],
};
const inboxViews: Record<InboxView, { name: string; examples: string[] }> = {
  review: { name: "Inbox items to review", examples: ["unread", "triage"] },
  automation: { name: "Automations", examples: ["automatic emails", "newsletters", "notifications from services"] },
  history: { name: "Inbox history", examples: ["archived", "handled items", "old messages"] },
  threads: { name: "Work threads", examples: ["conversations", "jobs in progress"] },
};
const assistantTabs: Record<AssistantTab, { name: string; examples: string[] }> = {
  threads: { name: "threads", examples: ["past chats", "what is it working on"] },
  routines: { name: "routines", examples: ["scheduled jobs", "cron", "recurring"] },
  permissions: { name: "can do", examples: ["permissions", "what is it allowed to do", "access"] },
};
const filterExamples: Record<TaskFilter, string[]> = {
  all: ["everything", "clear the filters"],
  open: ["unfinished", "still to do"],
  "due-today": ["deadlines today", "today's tasks"],
  planned: ["scheduled tasks", "tasks with a time"],
  waiting: ["blocked", "on hold"],
  done: ["completed", "finished"],
};
const sortExamples: Record<TaskSort, string[]> = {
  due: ["sort by deadline", "soonest"],
  created: ["sort by newest", "recently added"],
};

/** everything Ctrl K can open. nothing here writes, it only opens the normal view or dialog */
export function paletteCommands<Category extends string, Source extends string>(app: PaletteApp<Category, Source>): Command[] {
  const entries = <Key extends string>(record: Record<Key, unknown>) => Object.keys(record) as Key[];
  return [
    ...entries(paletteViews).map((view): Command => ({ id: `view:${view}`, name: paletteViews[view].name, group: "Go to", examples: paletteViews[view].examples, run: () => app.openView(view) })),
    { id: "add-task", name: "Add task", group: "Actions", examples: ["new task", "create a to do", "remember something", "capture"], run: app.addTask },
    { id: "add-block", name: "Add calendar block", group: "Actions", examples: ["new event", "block out time", "book time", "schedule something"], run: app.addBlock },
    ...(app.assistants ?? []).filter((assistant) => assistant.available).map((assistant): Command => ({
      id: `ask:${assistant.id}`, name: `Ask ${assistant.name}`, group: "Actions", examples: ["new thread", "ask a question", "start a chat", "get help with"], run: () => app.ask(assistant.id),
    })),
    { id: "reminders", name: "Reminders", group: "Actions", examples: ["alerts", "turn on notifications", "turn off notifications", "device notifications", "push"], run: app.openReminders },
    { id: "connections", name: "Connections", group: "Actions", examples: ["settings", "sources", "integrations", "linked accounts", "preferences"], run: () => app.openConnections() },
    { id: "theme", name: `Use ${app.themeTarget} theme`, group: "Actions", examples: ["dark mode", "light mode", "night mode", "too bright", "appearance", "colours"], run: app.toggleTheme },
    ...entries(connectionSections).map((section): Command => ({
      id: `connections:${section}`, name: connectionSections[section].title, group: "Connections", examples: connectionSections[section].examples, typedOnly: true, run: () => app.openConnections(section),
    })),
    ...taskFilters.map((filter): Command => ({ id: `filter:${filter}`, name: `${taskFilterLabel(filter)} tasks`, group: "Tasks view", examples: filterExamples[filter], typedOnly: true, run: () => app.showTasks({ filter }) })),
    ...app.categories.slice(1).map(({ id, label }): Command => ({ id: `category:${id}`, name: `${label} tasks`, group: "Tasks view", examples: ["area", "category"], typedOnly: true, run: () => app.showTasks({ category: id }) })),
    ...app.sources.slice(1).map(({ id, label }): Command => ({ id: `source:${id}`, name: `Tasks from ${label}`, group: "Tasks view", examples: ["source", "only show"], typedOnly: true, run: () => app.showTasks({ source: id }) })),
    ...taskSorts.map((sort): Command => ({ id: `sort:${sort}`, name: `Sort tasks: ${taskSortLabel(sort)}`, group: "Tasks view", examples: sortExamples[sort], typedOnly: true, run: () => app.showTasks({ sort }) })),
    { id: "layout:board", name: "Task boards", group: "Tasks view", examples: ["kanban", "columns", "projects"], typedOnly: true, run: () => app.showTasks({ layout: "board" }) },
    { id: "layout:list", name: "Task list", group: "Tasks view", examples: ["plain list", "rows"], typedOnly: true, run: () => app.showTasks({ layout: "list" }) },
    { id: "search-tasks", name: "Search tasks", group: "Tasks view", examples: ["find a task", "look for a task"], typedOnly: true, run: app.searchTasks },
    ...entries(calendarModes).map((mode): Command => ({ id: `calendar:${mode}`, name: `Calendar by ${mode}`, group: "Calendar view", examples: calendarModes[mode], typedOnly: true, run: () => app.showCalendar(mode) })),
    ...entries(inboxViews).filter((view) => view !== "threads" || app.assistants).map((view): Command => ({
      id: `inbox:${view}`, name: inboxViews[view].name, group: "Inbox view", examples: inboxViews[view].examples, typedOnly: true, run: () => app.showInbox(view),
    })),
    ...(app.assistants ? [
      { id: "questions", name: "Questions from your agents", group: "Inbox view", examples: ["yes or no", "cards", "approve something", "what do my agents need", "earlier answers"], typedOnly: true, run: () => app.showQuestions() },
      { id: "threads:board", name: "Thread board", group: "Inbox view", examples: ["threads in columns"], typedOnly: true, run: () => app.showThreads({ board: true }) },
      { id: "threads:list", name: "Thread list", group: "Inbox view", examples: ["threads in a list"], typedOnly: true, run: () => app.showThreads({ board: false }) },
      { id: "threads:all", name: "Threads from all assistants", group: "Inbox view", examples: ["every thread"], typedOnly: true, run: () => app.showThreads({ assistant: "all" }) },
    ] satisfies Command[] : []),
    ...(app.assistants ?? []).flatMap((assistant): Command[] => [
      { id: `threads:${assistant.id}`, name: `Threads from ${assistant.name}`, group: "Inbox view", examples: ["only this assistant"], typedOnly: true, run: () => app.showThreads({ assistant: assistant.id }) },
      ...entries(assistantTabs).filter((tab) => tab !== "routines" || assistant.id === "hermes").map((tab): Command => ({
        id: `assistant:${assistant.id}:${tab}`, name: `${assistant.name} ${assistantTabs[tab].name}`, group: "Assistants", examples: assistantTabs[tab].examples, typedOnly: true, run: () => app.showAssistant(assistant.id, tab),
      })),
    ]),
    ...app.questions.map(({ id, question }): Command => ({ id: `question:${id}`, name: question, group: "Questions", typedOnly: true, run: () => app.showQuestions(id) })),
    ...app.tasks.map(({ id, title }): Command => ({ id: `task:${id}`, name: title, group: "Tasks", typedOnly: true, run: () => app.openTask(id) })),
  ];
}

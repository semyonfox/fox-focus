import { Bell, Bot, CalendarDays, Clock3, Inbox, ListTodo, Moon, Plus, Search, Sun, type LucideIcon } from "lucide-react";
import { paletteViews } from "./palette-commands.ts";
import type { WorkspaceView } from "./workspace-view.ts";

const viewIcons: Record<WorkspaceView, LucideIcon> = { today: Clock3, agenda: CalendarDays, tasks: ListTodo, review: Inbox, assistants: Bot };
const viewOrder: WorkspaceView[] = ["today", "agenda", "tasks", "review", "assistants"];

export function WorkspaceHeader({ inert, active, reviewCount, reminderCount, themeTarget, onView, onSearch, onReminders, onTheme, onAddTask }: {
  inert: boolean;
  active: WorkspaceView;
  reviewCount: number;
  reminderCount: number;
  themeTarget: "light" | "dark";
  onView: (view: WorkspaceView) => void;
  onSearch: () => void;
  onReminders: () => void;
  onTheme: () => void;
  onAddTask: () => void;
}) {
  return (
    <header className="command-bar" aria-hidden={inert} inert={inert}>
      <div className="brand-lockup">
        <img className="fox-mark" src="/favicon.svg" alt="" />
        <div><strong>Fox Focus</strong></div>
      </div>
      <nav className="workspace-nav" aria-label="Workspace views">
        {viewOrder.map((view) => {
          const Icon = viewIcons[view];
          return <button key={view} className={active === view ? "workspace-nav-item workspace-nav-item--active" : "workspace-nav-item"} type="button" aria-current={active === view ? "page" : undefined} onClick={() => onView(view)}>
            <Icon size={14} /><span>{paletteViews[view].name}</span>{view === "review" && reviewCount ? <b>{reviewCount}</b> : null}
          </button>;
        })}
      </nav>
      <div className="command-actions">
        <button className="quiet-action theme-action" type="button" onClick={onSearch} aria-label="Search" aria-keyshortcuts="Control+K Meta+K" title="Search (Ctrl K)"><Search size={15} /></button>
        <button className="quiet-action notification-action" type="button" onClick={onReminders} aria-label={`Open ${reminderCount} reminders`}><Bell size={15} />{reminderCount ? <b>{reminderCount}</b> : null}<span>Reminders</span></button>
        <button className="quiet-action theme-action" type="button" onClick={onTheme} aria-label={`Switch to ${themeTarget} theme`} title={`Switch to ${themeTarget} theme`}>{themeTarget === "light" ? <Sun size={15} /> : <Moon size={15} />}</button>
        <button className="capture-button" type="button" onClick={onAddTask}><Plus size={15} /><span>Add task</span></button>
      </div>
    </header>
  );
}

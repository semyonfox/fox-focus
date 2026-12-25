/** the parts of the connections drawer. Search opens them by this id, so a new part belongs here */
export const connectionSections = {
  "task-source-keys": { title: "Task sources", examples: ["todoist api key", "linear api key", "add a token", "disconnect todoist", "disconnect linear"] },
  "anonymous-usage": { title: "Anonymous usage", examples: ["privacy", "tracking", "stop sending stats", "analytics", "telemetry", "opt out"] },
  "calendar-accounts": { title: "Calendar and task accounts", examples: ["connect google", "connect microsoft", "outlook", "reconnect my calendar", "refresh google", "sync now"] },
  "legacy-migration": { title: "Legacy task migration", examples: ["move my old tasks to google", "import fox tasks"] },
  "todoist-migration": { title: "Move open tasks to Todoist", examples: ["migrate to todoist", "copy tasks into todoist"] },
  "list-routing": { title: "List routing", examples: ["which area a list belongs to", "map my lists", "change a list's category"] },
  "imported-calendar": { title: "Imported calendar context", examples: ["events from google", "what was imported"] },
  "imported-tasks": { title: "Imported tasks", examples: ["tasks from other apps", "adopt a task"] },
} as const;

export type ConnectionSection = keyof typeof connectionSections;

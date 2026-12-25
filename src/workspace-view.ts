import type { SectionAnchor } from "./model.ts";

export type WorkspaceView = Exclude<SectionAnchor, "signals">;

export function workspaceViewFromLocation(): WorkspaceView {
  if (typeof window === "undefined") return "today";
  const value = window.location.hash.slice(1);
  return value === "agenda" || value === "tasks" || value === "review" || value === "assistants" ? value : "today";
}

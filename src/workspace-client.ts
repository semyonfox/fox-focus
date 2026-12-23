import {
  createInitialData,
  isPrototypeData,
  isRecord,
  isTask,
  storageKey,
  type PrototypeData,
  type ResolvedTheme,
  type Task,
} from "./model.ts";

export function loadData(): PrototypeData {
  if (typeof window === "undefined") return createInitialData();

  try {
    const stored = window.localStorage.getItem(storageKey);
    if (!stored) return createInitialData();
    const parsed: unknown = JSON.parse(stored);
    return isPrototypeData(parsed) ? parsed : createInitialData();
  } catch {
    return createInitialData();
  }
}

export const themeStorageKey = "fox-focus-theme";

export function loadTheme(): ResolvedTheme {
  if (typeof window === "undefined") return "light";
  try {
    const stored = window.localStorage.getItem(themeStorageKey);
    if (stored === "light" || stored === "black") return stored;
  } catch {}
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "black" : "light";
}

export type HermesAdoptionPreview = {
  id: string;
  status: "awaiting_approval";
  before: Record<string, unknown>;
  after: Task;
  expiresAt: string;
};

export function isHermesAdoptionPreview(value: unknown): value is HermesAdoptionPreview {
  return isRecord(value) && typeof value.id === "string" && value.status === "awaiting_approval" &&
    isRecord(value.before) && isTask(value.after) && typeof value.expiresAt === "string";
}

export function isServerSnapshot(value: unknown): value is ServerSnapshot {
  return isRecord(value) && typeof value.revision === "number" && Number.isSafeInteger(value.revision) &&
    value.revision >= 0 && isPrototypeData(value.data);
}

export type ServerSnapshot = { revision: number; data: PrototypeData };

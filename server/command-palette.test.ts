import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { commandSearch } from "../src/command-search.ts";
import { connectionSections } from "../src/connection-sections.ts";
import { paletteCommands } from "../src/palette-commands.ts";

function open(opened: string[] = []) {
  const record = (name: string) => (...values: unknown[]) => { opened.push([name, ...values.map((value) => JSON.stringify(value))].join(" ")); };
  return paletteCommands({
    assistants: [
      { id: "fox", name: "Fox", role: "", engine: "claude", available: true },
      { id: "hermes", name: "Hermes", role: "", engine: "hermes", available: false },
    ],
    tasks: [{ id: "t1", title: "Return library books 2026" }],
    questions: [{ id: "q1", question: "Ship the dark theme tonight?" }],
    categories: [{ id: "all", label: "All" }, { id: "Health", label: "Health" }],
    sources: [{ id: "all", label: "All sources" }, { id: "todoist", label: "Todoist" }],
    themeTarget: "light",
    openView: record("view"), openTask: record("task"), addTask: record("add"), addBlock: record("block"), ask: record("ask"),
    openReminders: record("reminders"), openConnections: record("connections"), toggleTheme: record("theme"), showTasks: record("tasks"),
    searchTasks: record("search"), showCalendar: record("calendar"), showInbox: record("inbox"), showThreads: record("threads"), showQuestions: record("questions"), showAssistant: record("assistant"),
  });
}

test("search opens the exact view, setting or dialog", () => {
  const opened: string[] = [];
  const search = commandSearch(open(opened));
  for (const query of ["stop sending stats", "calednar by month", "library books", "ship the drak theme", "yes or no", "schedulde jobs", "block out time"]) search(query).results[0]?.run();
  assert.deepEqual(opened, ['connections "anonymous-usage"', 'calendar "month"', 'task "t1"', 'questions "q1"', "questions", 'assistant "hermes" "routines"', "block"]);
  assert.equal(search("2025").closest, true);
});

test("every command has its own id, and an assistant that is off can't be asked", () => {
  const ids = open().map((command) => command.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes("ask:fox"));
  assert.ok(!ids.includes("ask:hermes"));
});

test("every connections section search opens is still in the drawer", () => {
  const source = readdirSync("src").filter((file) => file.endsWith(".tsx")).map((file) => readFileSync(`src/${file}`, "utf8")).join("");
  assert.deepEqual(Object.keys(connectionSections).filter((id) => !source.includes(`id="${id}"`)), []);
});

import type { ImportedRecord } from "@shared/integration-model";
import { projectBoards, type ProjectBoard } from "@shared/task-boards";
import type { TaskRow } from "@shared/row-model";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, View } from "react-native";
import type { Rows } from "@/lib/api";
import { dublinDateKey } from "@/lib/dates";
import { canTick, dueLabel, isDone, listName, taskTitle } from "@/lib/derive";
import { useStore } from "@/lib/store";
import { colors, radius, space } from "@/lib/theme";
import { tickTask } from "./rows";
import { Checkbox, Chip, T } from "./ui";

function externalId(task: TaskRow): string | null {
  return "ref" in task.binding ? task.binding.ref.externalId : null;
}

export function boardsFor(rows: Rows, records: readonly ImportedRecord[], needle: string, view: "open" | "done"): ProjectBoard[] {
  const today = dublinDateKey();
  const query = needle.trim().toLowerCase();
  const titled = (title: string, extra: string) => !query || title.toLowerCase().includes(query) || extra.toLowerCase().includes(query);
  return projectBoards({
    places: records,
    tasks: rows.tasks.flatMap(task => {
      const title = taskTitle(rows, task);
      const list = listName(rows, task);
      const done = isDone(task);
      if (done !== (view === "done") || task.unavailableAt || !titled(title, list)) return [];
      return [{
        id: task.id,
        provider: task.binding.kind === "todoist" || task.binding.kind === "google" ? task.binding.kind : "fox",
        externalId: externalId(task),
        title,
        detail: [list, dueLabel(rows, task)].filter((part): part is string => Boolean(part)).join(" · "),
        done,
        overdue: !done && Boolean(task.observed?.doOn && task.observed.doOn < today),
        area: list,
        canToggle: canTick(task),
      }];
    }),
    imports: records.flatMap(record => {
      if ((record.provider !== "linear" && record.provider !== "microsoft") || record.adoptedTaskId) return [];
      const done = record.status === "completed" || record.status === "canceled";
      if (done !== (view === "done") || !titled(record.title, record.containerName)) return [];
      return [{
        provider: record.provider, externalId: record.externalId, title: record.title,
        detail: [record.sectionName, record.dueOn].filter((part): part is string => Boolean(part)).join(" · "),
        done, overdue: !done && record.dueOn !== null && record.dueOn < today,
        project: record.containerName, column: record.sectionName ?? "", href: record.sourceUrl ?? null,
      }];
    }),
    hermes: [],
  });
}

export function ProjectBoards({ records, needle, view }: { records: readonly ImportedRecord[]; needle: string; view: "open" | "done" }) {
  const { rows, run } = useStore();
  const boards = useMemo(() => boardsFor(rows, records, needle, view), [rows, records, needle, view]);
  const [picked, setPicked] = useState<string | null>(null);
  const selected = boards.find(board => board.id === picked) ?? boards[0];
  const boardChips = useMemo(() => {
    const names = new Map<string, number>();
    for (const board of boards) names.set(board.name, (names.get(board.name) ?? 0) + 1);
    return boards.map(board => {
      let count = 0;
      for (const column of board.columns) {
        for (const card of column.cards) if (!card.done) count += 1;
      }
      const shared = (names.get(board.name) ?? 0) > 1;
      return { id: board.id, label: `${shared ? `${board.name} · ${board.source}` : board.name} ${count}` };
    });
  }, [boards]);
  const taskById = useMemo(() => new Map(rows.tasks.map(task => [task.id, task])), [rows.tasks]);
  if (!selected) return <T size="small" tone="faint" style={styles.empty}>No projects yet</T>;

  return (
    <View style={styles.wrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.projects}>
        {boardChips.map(chip => (
          <Chip key={chip.id} label={chip.label} on={chip.id === selected.id} onPress={() => setPicked(chip.id)} />
        ))}
      </ScrollView>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.columns}>
        {selected.columns.map(column => (
          <View key={column.name} style={styles.column}>
            <T size="small" tone="faint" bold>{`${column.name} · ${column.cards.length}`}</T>
            {column.cards.map(card => (
              <View key={card.key} style={styles.card}>
                {card.canToggle && card.taskId ? (
                  <Checkbox
                    label={`${card.done ? "Reopen" : "Complete"} ${card.title}`}
                    checked={card.done}
                    onPress={() => {
                      const task = card.taskId ? taskById.get(card.taskId) : undefined;
                      if (task) void run(tickTask(task, isDone(task)));
                    }}
                  />
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={card.title}
                  style={styles.cardBody}
                  onPress={() => {
                    if (card.href) void Linking.openURL(card.href);
                    else if (card.taskId) router.push({ pathname: "/task/[id]", params: { id: card.taskId } });
                  }}
                >
                  <T numberOfLines={3} tone={card.done ? "faint" : "text"} style={card.done ? styles.done : undefined}>{card.title}</T>
                  {card.detail ? <T size="tiny" tone={card.overdue ? "amber" : "faint"} numberOfLines={1}>{card.detail}</T> : null}
                </Pressable>
              </View>
            ))}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: space.md, marginBottom: space.md },
  projects: { gap: space.sm, paddingVertical: space.xs },
  columns: { gap: space.sm, alignItems: "flex-start" },
  column: { width: 240, gap: space.sm, backgroundColor: colors.panel, borderRadius: radius, padding: space.md },
  card: { flexDirection: "row", alignItems: "flex-start", gap: space.sm, backgroundColor: colors.page, borderRadius: radius, padding: space.sm },
  cardBody: { flex: 1, gap: 2 },
  done: { textDecorationLine: "line-through" },
  empty: { marginTop: space.md },
});

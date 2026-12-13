import type { ImportedRecord } from "@shared/integration-model";
import type { BoardCard } from "@shared/task-boards";
import { router } from "expo-router";
import { memo, useCallback, useMemo, useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { boardsFor } from "@/lib/board-view";
import { isDone } from "@/lib/derive";
import { useStore } from "@/lib/store";
import { colors, radius, space } from "@/lib/theme";
import { tickTask } from "./rows";
import { Checkbox, Chip, T } from "./ui";

const columnWidth = 248;
const columnSnap = columnWidth + space.sm;

const BoardCardView = memo(function BoardCardView({ card, onToggle, onOpen }: {
  card: BoardCard;
  onToggle: (taskId: string) => void;
  onOpen: (card: BoardCard) => void;
}) {
  return (
    <View style={[styles.card, card.overdue && styles.cardOverdue]}>
      {card.canToggle && card.taskId ? (
        <Checkbox
          label={`${card.done ? "Reopen" : "Complete"} ${card.title}`}
          checked={card.done}
          onPress={() => { if (card.taskId) onToggle(card.taskId); }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={card.overdue ? `${card.title}, overdue. ${card.detail}` : `${card.title}. ${card.detail}`}
        style={styles.cardBody}
        onPress={() => onOpen(card)}
      >
        <T numberOfLines={3} tone={card.done ? "faint" : "text"} style={card.done ? styles.done : undefined}>{card.title}</T>
        {card.detail ? <T size="tiny" tone={card.overdue ? "amber" : "faint"} numberOfLines={2}>{card.detail}</T> : null}
      </Pressable>
    </View>
  );
});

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
  const onToggle = useCallback((taskId: string) => {
    const task = taskById.get(taskId);
    if (task) void run(tickTask(task, isDone(task)));
  }, [run, taskById]);
  const onOpen = useCallback((card: BoardCard) => {
    if (card.href) void Linking.openURL(card.href);
    else if (card.taskId) router.push({ pathname: "/task/[id]", params: { id: card.taskId } });
  }, []);
  if (!selected) return <T size="small" tone="faint" style={styles.empty}>No projects yet</T>;

  return (
    <View style={styles.wrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.projects}>
        {boardChips.map(chip => (
          <Chip key={chip.id} label={chip.label} on={chip.id === selected.id} onPress={() => setPicked(chip.id)} />
        ))}
      </ScrollView>
      <T size="small" tone="muted">{`${selected.source} · ${selected.name}`}</T>
      <ScrollView
        key={selected.id}
        horizontal
        nestedScrollEnabled
        decelerationRate="fast"
        snapToInterval={columnSnap}
        snapToAlignment="start"
        disableIntervalMomentum
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.columns}
      >
        {selected.columns.map(column => (
          <View key={column.name} style={styles.column}>
            <T size="small" tone="faint" bold>{`${column.name} · ${column.cards.length}`}</T>
            {column.cards.map(card => (
              <BoardCardView key={card.key} card={card} onToggle={onToggle} onOpen={onOpen} />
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
  column: { width: columnWidth, gap: space.sm, backgroundColor: colors.panel, borderRadius: radius, padding: space.md },
  card: {
    flexDirection: "row", alignItems: "flex-start", gap: space.sm, backgroundColor: colors.page,
    borderRadius: radius, padding: space.sm, borderLeftWidth: 3, borderLeftColor: "transparent",
  },
  cardOverdue: { borderLeftColor: colors.amber },
  cardBody: { flex: 1, gap: 2, minHeight: 48, justifyContent: "center" },
  done: { textDecorationLine: "line-through" },
  empty: { marginTop: space.md },
});

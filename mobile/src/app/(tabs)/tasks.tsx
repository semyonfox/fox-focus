import type { TaskRow } from "@shared/row-model";
import { useState } from "react";
import { RefreshControl, SectionList, StyleSheet, View } from "react-native";
import { ProjectBoards } from "@/components/boards";
import { NewTask } from "@/components/new-task";
import { TaskItem } from "@/components/rows";
import { DockScene } from "@/components/dock";
import { ConnectPrompt } from "@/components/status-line";
import { Button, Chip, Field, Section, T } from "@/components/ui";
import { doneTasks, groupByWhen, listName, openTasks, taskTitle } from "@/lib/derive";
import { useDock } from "@/lib/dock";
import { useStore } from "@/lib/store";
import { colors, space } from "@/lib/theme";

export default function Tasks() {
  const { rows, loading, refresh, connection, ready, actionError, error, loadedAt } = useStore();
  const dock = useDock();
  const [view, setView] = useState<"open" | "done">("open");
  const [layout, setLayout] = useState<"board" | "list">("board");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const needle = query.trim().toLowerCase();
  const matches = (task: TaskRow) => !needle ||
    taskTitle(rows, task).toLowerCase().includes(needle) || listName(rows, task).toLowerCase().includes(needle);
  const sections = view === "open"
    ? groupByWhen(rows, openTasks(rows).filter(matches))
    : [{ title: "Done", data: doneTasks(rows).filter(matches).slice(0, 100) }].filter(section => section.data.length);

  return (
    <DockScene tab="tasks">
      <SectionList
        style={styles.list}
        contentContainerStyle={styles.content}
        sections={layout === "board" ? [] : sections}
        keyExtractor={task => task.id}
        stickySectionHeadersEnabled={false}
        keyboardShouldPersistTaps="handled"
        onScroll={dock.onScroll}
        scrollEventThrottle={16}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={refresh} tintColor={colors.muted} colors={[colors.page]} progressBackgroundColor={colors.accent} />}
        ListHeaderComponent={
          <View>
            {actionError ? <T tone="amber" accessibilityRole="alert" accessibilityLiveRegion="polite">{actionError}</T> : null}
            {error ? <T tone="amber" accessibilityRole="alert">{error}. Pull down to retry reading tasks.</T> : null}
            {adding ? <NewTask onClose={() => setAdding(false)} /> : null}
            <View style={styles.chips}>
              <Chip label="Boards" on={layout === "board"} onPress={() => setLayout("board")} />
              <Chip label="List" on={layout === "list"} onPress={() => setLayout("list")} />
              <Chip label="Open" on={view === "open"} onPress={() => setView("open")} />
              <Chip label="Done" on={view === "done"} onPress={() => setView("done")} />
              {!adding && connection ? <View style={styles.add}><Button label="Add task" tone="primary" onPress={() => setAdding(true)} /></View> : null}
            </View>
            {layout === "board" ? <ProjectBoards records={rows.taskRecords} needle={query} view={view} /> : null}
            <Field label="Search task titles" value={query} onChangeText={setQuery} placeholder="Search" autoCorrect={false} returnKeyType="search" />
          </View>
        }
        renderSectionHeader={({ section }) => <Section title={section.title} count={section.data.length} />}
        renderItem={({ item }) => <TaskItem task={item} />}
        ListEmptyComponent={layout === "board" ? undefined : ready && !connection
          ? <ConnectPrompt />
          : <T size="small" tone="faint" style={styles.empty}>{!ready || loading && !loadedAt ? "Loading tasks…" : error && !loadedAt ? "Tasks unavailable · pull down to retry" : needle ? "No matches" : "Nothing here"}</T>}
      />
    </DockScene>
  );
}

const styles = StyleSheet.create({
  list: { flex: 1, backgroundColor: colors.page },
  content: { padding: space.lg, paddingBottom: 120 },
  chips: { flexDirection: "row", gap: space.sm, marginBottom: space.md, marginTop: space.md },
  add: { marginLeft: "auto" },
  empty: { marginTop: space.xl },
});

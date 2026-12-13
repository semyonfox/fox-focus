import { createJob } from "@shared/inbox-client";
import { requestTaskPlan } from "@shared/row-client";
import type { Priority } from "@shared/model";
import type { TaskPlanRow } from "@shared/row-model";
import { taskCommandStatus } from "@shared/task-command-status";
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Linking, StyleSheet, View } from "react-native";
import { PlanEditor, type PlanFields } from "@/components/plan-editor";
import { tickTask, ThreadItem } from "@/components/rows";
import { Actions, Button, Chip, Composer, Fact, Missing, Panel, Screen, Section, T } from "@/components/ui";
import { expectOk, oneLine, randomKey } from "@/lib/api";
import { dayLabel, whenLabel } from "@/lib/dates";
import { activeJobFor, assistantAvailable, canTick, isDone, isPending, isStuck, jobsFor, jobThread, latestTaskAction, listName, planFor, taskTitle } from "@/lib/derive";
import { useStore } from "@/lib/store";
import { space } from "@/lib/theme";

const priorities: { value: Priority; label: string }[] = [
  { value: "high", label: "High" }, { value: "medium", label: "Medium" }, { value: "low", label: "Low" },
];

export default function TaskScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { rows, run } = useStore();
  const [asking, setAsking] = useState(false);
  const task = rows.tasks.find(candidate => candidate.id === id);
  if (!task) return <Missing />;

  const plan = planFor(rows, task.id);
  const action = latestTaskAction(rows, task.id);
  const done = isDone(task);
  const pending = isPending(action) || task.binding.kind === "pending";
  const title = taskTitle(rows, task);
  const jobs = jobsFor(rows, { taskId: task.id });
  const sourceUrl = task.observed?.sourceUrl;

  const facts = [
    { label: "List", value: listName(rows, task) },
    { label: "Status", value: taskCommandStatus(task, action) },
    task.observed?.doOn ? { label: "Do on", value: dayLabel(task.observed.doOn) } : null,
    plan?.deadlineOn ? { label: "Deadline", value: dayLabel(plan.deadlineOn) } : null,
    plan?.plannedAt ? { label: "Planned", value: whenLabel(plan.plannedAt) } : plan?.plannedOn ? { label: "Planned", value: dayLabel(plan.plannedOn) } : null,
    plan?.estimateMinutes ? { label: "Estimate", value: `${plan.estimateMinutes} min` } : null,
  ].filter((fact): fact is { label: string; value: string } => fact !== null);

  // plans are stored in Fox Focus. Saving one leaves the Google task alone
  const savePlan = (current: TaskPlanRow, change: Partial<Pick<TaskPlanRow, "priority" | "waiting"> & PlanFields>, done?: string) =>
    run(async () => expectOk(await requestTaskPlan(task.id, {
      version: current.version,
      priority: change.priority ?? current.priority,
      waiting: change.waiting ?? current.waiting,
      deadlineOn: change.deadlineOn !== undefined ? change.deadlineOn : current.deadlineOn,
      plannedOn: change.plannedOn !== undefined ? change.plannedOn : current.plannedOn,
      plannedAt: change.plannedAt !== undefined ? change.plannedAt : current.plannedAt,
      estimateMinutes: change.estimateMinutes !== undefined ? change.estimateMinutes : current.estimateMinutes,
    }), "Could not save the plan"), done);
  const active = activeJobFor(rows, { taskId: task.id });

  const handOver = async (text: string) => {
    const ok = await run(() => createJob({ idempotencyKey: randomKey(), title: oneLine(title, 200), instruction: text, taskId: task.id }), "Handed to Hermes");
    if (ok) setAsking(false);
    return ok;
  };

  return (
    <Screen>
      <T size="title" bold>{title}</T>
      <Panel>{facts.map(fact => <Fact key={fact.label} label={fact.label} value={fact.value} />)}</Panel>
      {task.observed?.notes ? <Panel><T size="small" tone="muted">{task.observed.notes}</T></Panel> : null}
      {isStuck(action) ? <T size="small" tone="amber" style={styles.gap}>{action?.error ?? "The source didn't take that change"}</T> : null}

      {plan ? (
        <View style={styles.chips}>
          {priorities.map(option => (
            <Chip key={option.value} label={option.label} on={plan.priority === option.value} onPress={() => { void savePlan(plan, { priority: option.value }); }} />
          ))}
          <Chip label="Waiting" on={plan.waiting} onPress={() => { void savePlan(plan, { waiting: !plan.waiting }); }} />
        </View>
      ) : null}
      {plan && !done ? <PlanEditor key={plan.version} plan={plan} onSave={next => savePlan(plan, next, "Plan saved")} /> : null}

      <Actions>
        <Button
          label={done ? "Reopen" : "Done"}
          tone="primary"
          disabled={pending || isStuck(action) || !canTick(task)}
          onPress={() => { void run(tickTask(task, done)); }}
        />
        {active
          ? <Button label="Open Hermes thread" onPress={() => router.push({ pathname: "/job/[id]", params: { id: active.id } })} />
          : !asking ? <Button label="Hand to Hermes" disabled={task.binding.kind === "pending" || !assistantAvailable(rows, "hermes")} onPress={() => setAsking(true)} /> : null}
        {sourceUrl ? <Button label="Open in Google" tone="quiet" onPress={() => { void Linking.openURL(sourceUrl); }} /> : null}
      </Actions>
      {asking ? <Composer placeholder="What should Hermes do?" submitLabel="Hand over" onSubmit={handOver} onCancel={() => setAsking(false)} /> : null}

      {jobs.length ? (
        <>
          <Section title="Hermes" count={jobs.length} />
          {jobs.map(job => <ThreadItem key={job.id} thread={jobThread(job)} />)}
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  gap: { marginTop: space.md },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginTop: space.md },
});

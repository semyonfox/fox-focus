import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActionRow, TaskRow } from "../src/row-model.ts";
import { actionSource, isProviderTaskRow, taskCommandStatus } from "../src/task-command-status.ts";

const instant = "2026-09-11T10:00:00.000Z";

function row(kind: TaskRow["binding"]["kind"], status: "open" | "completed" | null = "open"): TaskRow {
  const binding = kind === "legacy"
    ? { kind: "legacy" as const, source: {} }
    : kind === "pending"
      ? { kind: "pending" as const, destination: { accountId: "acc", listId: "list" }, createActionId: "create-1" }
      : { kind, ref: { accountId: "acc", listId: "list", externalId: "ext" } };
  return {
    id: "task-1", version: 1, binding, observed: status === null ? null : {
      title: "Task", notes: null, status, completedAt: status === "completed" ? instant : null, doOn: null,
      parentId: null, position: null, sourceUrl: null, etag: null, observedAt: instant, completionWritable: true,
    },
    unavailableAt: null, intentVersion: 1, originInboxId: null, createdAt: instant, updatedAt: instant,
  };
}

function action(state: ActionRow["state"], payload: ActionRow["payload"]): ActionRow {
  return {
    id: "action-1", version: 1, payload, operationKey: "op", requestHash: "hash",
    approval: { actor: "owner", at: instant, previewText: "Approve" },
    state, attemptCount: 1, nextAttemptAt: null, claimId: null, leaseUntil: null,
    receipt: null, error: null, createdAt: instant, updatedAt: instant,
  };
}

const status = (provider: "todoist" | undefined, after: "open" | "completed"): ActionRow["payload"] => ({
  kind: "task-status", ...(provider ? { provider } : {}), taskId: "task-1",
  target: { accountId: "acc", listId: "list", externalId: "ext" },
  expectedTaskVersion: 1, intentVersion: 1, expectedEtag: null, before: after === "completed" ? "open" : "completed", after,
});

test("status text follows the command, then the provider row", () => {
  assert.equal(isProviderTaskRow(row("google")), true);
  assert.equal(isProviderTaskRow(row("todoist")), true);
  assert.equal(isProviderTaskRow(row("pending")), false);
  assert.equal(isProviderTaskRow(row("legacy")), false);
  assert.equal(isProviderTaskRow(null), false);

  const todoist = row("todoist");
  assert.equal(taskCommandStatus(todoist, null), "Open in Todoist");
  assert.equal(taskCommandStatus(row("todoist", "completed"), null), "Completed in Todoist");
  assert.equal(taskCommandStatus(row("google"), action("queued", status(undefined, "completed"))), "Completion pending in Google");
  assert.equal(taskCommandStatus(todoist, action("running", status("todoist", "open"))), "Reopen pending in Todoist");
  assert.equal(taskCommandStatus(todoist, action("unknown", status("todoist", "completed"))), "Outcome unknown · reconciliation required");
  assert.equal(taskCommandStatus(todoist, action("conflict", status("todoist", "open"))), "Todoist changed · review required");
  assert.equal(taskCommandStatus(row("google"), action("failed", status(undefined, "completed"))), "Google change failed");
  assert.equal(taskCommandStatus(todoist, action("cancelled", status("todoist", "completed"))), "Open in Todoist");
  assert.equal(taskCommandStatus(row("pending", null), null), "Awaiting Google creation confirmation");
  assert.equal(taskCommandStatus(row("legacy", "completed"), action("failed", status(undefined, "open"))), "Completed at source");
  assert.equal(taskCommandStatus(row("legacy"), null), "Open at source");
  assert.equal(actionSource(action("queued", status("todoist", "open"))), "Todoist");
  assert.equal(actionSource(action("queued", status(undefined, "completed"))), "Google");
});

test("a queued create says it is still pending in Google", () => {
  const create: ActionRow["payload"] = {
    kind: "task-create", taskId: "task-1", destination: { accountId: "acc", listId: "list" },
    nonce: "nonce", title: "New", notes: "", doOn: null,
  };
  assert.equal(taskCommandStatus(row("pending", null), action("queued", create)), "Creation pending in Google");
  assert.equal(actionSource(action("queued", create)), "Google");
});

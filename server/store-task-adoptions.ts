import type { DatabaseSync } from 'node:sqlite';
import { isPrototypeData } from '../src/model.ts';
import { rollbackOpenTransaction } from './db-perf.ts';
import { stringOrNull } from './sql-values.ts';
import {
  rowToTaskAdoption,
  type Snapshot,
  type TaskAdoptionRequest,
  type TaskAdoptionSource,
} from './store-records.ts';

export function createTaskAdoptionRows(db: DatabaseSync, read: () => Snapshot) {
  function createTaskAdoption(request: Omit<TaskAdoptionRequest, 'status' | 'approvedAt' | 'adoptedTaskId'>): TaskAdoptionRequest {
    db.prepare(`INSERT INTO task_adoption_requests (
      id, source, external_id, container_id, workspace_revision, before_json, task_json, status, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting_approval', ?, ?)`).run(
      request.id,
      request.source,
      request.externalId,
      request.containerId,
      request.workspaceRevision,
      JSON.stringify(request.before),
      JSON.stringify(request.task),
      request.createdAt,
      request.expiresAt,
    );
    const created = getTaskAdoption(request.id);
    if (!created) throw new Error('Task adoption request was not stored');
    return created;
  }

  function getTaskAdoption(id: string): TaskAdoptionRequest | null {
    return rowToTaskAdoption(db.prepare('SELECT * FROM task_adoption_requests WHERE id=?').get(id) as Record<string, unknown> | undefined);
  }

  function approveTaskAdoption(id: string, now: string): { request: TaskAdoptionRequest; snapshot: Snapshot; adoptedTaskId: string } | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      const request = getTaskAdoption(id);
      if (!request || request.status === 'expired' || (request.status === 'awaiting_approval' && request.expiresAt <= now)) {
        if (request?.status === 'awaiting_approval') {
          db.prepare("UPDATE task_adoption_requests SET status='expired' WHERE id=?").run(id);
          db.exec('COMMIT');
        } else {
          db.exec('ROLLBACK');
        }
        return null;
      }
      const snapshot = read();
      if (request.status === 'awaiting_approval' && snapshot.revision !== request.workspaceRevision) {
        db.exec('ROLLBACK');
        return null;
      }
      const requestedProvider = request.source === 'google'
        ? 'google_tasks'
        : request.source === 'microsoft'
          ? 'microsoft_todo'
          : 'hermes';
      const sourceLink = request.task.externalLinks?.find(link =>
        link.provider === requestedProvider && link.containerId === request.containerId && link.externalId === request.externalId);
      const existing = sourceLink ? snapshot.data.tasks.find(task => task.externalLinks?.some(link =>
        link.provider === sourceLink.provider && link.connectionId === sourceLink.connectionId &&
        link.containerId === sourceLink.containerId && link.externalId === sourceLink.externalId)) : undefined;
      const target = snapshot.data.tasks.find(task => task.id === request.task.id);
      if (!existing && request.status === 'awaiting_approval') {
        const tasks = target
          ? snapshot.data.tasks.map(task => task.id === target.id ? request.task : task)
          : [request.task, ...snapshot.data.tasks];
        const data = { ...snapshot.data, tasks };
        if (!isPrototypeData(data)) throw new Error('Task adoption produced an invalid workspace');
        db.prepare('UPDATE workspace SET revision=revision+1, data=?, updated_at=? WHERE id=1')
          .run(JSON.stringify(data), now);
      }
      const adoptedTaskId = request.adoptedTaskId ?? existing?.id ?? request.task.id;
      db.prepare("UPDATE task_adoption_requests SET status='approved', approved_at=COALESCE(approved_at, ?), adopted_task_id=COALESCE(adopted_task_id, ?) WHERE id=?")
        .run(now, adoptedTaskId, id);
      db.exec('COMMIT');
      const approved = getTaskAdoption(id);
      if (!approved) throw new Error('Task adoption disappeared');
      return { request: approved, snapshot: read(), adoptedTaskId };
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  function findAdoptedTaskId(source: TaskAdoptionSource, connectionId: string | null, containerId: string, externalId: string): string | null {
    const row = db.prepare(`SELECT adopted_task_id FROM task_adoption_requests
      WHERE source=? AND container_id=? AND external_id=? AND status='approved' AND adopted_task_id IS NOT NULL
        AND COALESCE(json_extract(before_json, '$.connectionId'), '')=?
      ORDER BY approved_at DESC LIMIT 1`).get(source, containerId, externalId, connectionId ?? '') as Record<string, unknown> | undefined;
    return stringOrNull(row?.adopted_task_id);
  }

  return { createTaskAdoption, getTaskAdoption, approveTaskAdoption, findAdoptedTaskId };
}

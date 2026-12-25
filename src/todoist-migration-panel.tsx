import { useEffect, useState } from "react";
import { ArrowRightLeft } from "lucide-react";
import { connectionSections } from "./connection-sections.ts";
import { isRecord } from "./model.ts";

type Item = { sourceKey: string; source: string; title: string; dueOn: string | null; listName: string; projectName: string; createProject: boolean };
type Preview = { items: Item[]; skipped: Array<{ sourceKey: string; source: string; title: string; reason: string }>; hash: string };
type Status = { approvedAt: string; finishedAt: string | null; running: boolean; counts: Record<"total" | "queued" | "succeeded" | "failed" | "unknown", number> };

const base = "/api/v1/connections/todoist/migration";
const sourceLabel: Record<string, string> = { google: "Google", "fox-focus": "Fox Focus", hermes: "Hermes" };

function isItem(value: unknown): value is Item {
  return isRecord(value) && typeof value.sourceKey === "string" && typeof value.source === "string" && typeof value.title === "string" &&
    (value.dueOn === null || typeof value.dueOn === "string") && typeof value.listName === "string" &&
    typeof value.projectName === "string" && typeof value.createProject === "boolean";
}

function isPreview(value: unknown): value is Preview {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(isItem) && typeof value.hash === "string" &&
    Array.isArray(value.skipped) && value.skipped.every(entry => isRecord(entry) && typeof entry.title === "string" && typeof entry.reason === "string");
}

function isStatus(value: unknown): value is Status {
  return isRecord(value) && typeof value.approvedAt === "string" && (value.finishedAt === null || typeof value.finishedAt === "string") &&
    typeof value.running === "boolean" && isRecord(value.counts) && typeof value.counts.total === "number";
}

async function post(path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(isRecord(value) && typeof value.error === "string" ? value.error : `Fox Focus answered ${response.status}`);
  return value;
}

// the list shown here is the approval: the server refuses unless it still builds this exact batch
export function TodoistMigrationPanel() {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    try {
      const value: unknown = await (await fetch(base, { headers: { Accept: "application/json" } })).json();
      setStatus(isRecord(value) && isStatus(value.migration) ? value.migration : null);
    } catch {}
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!status || status.finishedAt) return;
    const timer = window.setInterval(() => void load(), 3_000);
    return () => window.clearInterval(timer);
  }, [status]);

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await run(); } catch (failure) { setError(failure instanceof Error ? failure.message : "Something went wrong. Nothing was approved."); } finally { setBusy(false); }
  }

  const projects = preview ? [...new Set(preview.items.map(item => item.projectName))] : [];
  return (
    <section className="task-migration-panel todoist-migration" id="todoist-migration" aria-labelledby="todoist-migration-heading">
      <header>
        <span><ArrowRightLeft size={14} /><strong id="todoist-migration-heading">{connectionSections["todoist-migration"].title}</strong></span>
        <button className="secondary-action" type="button" disabled={busy || Boolean(status && !status.finishedAt)} onClick={() => void act(async () => {
          const value = await post("/preview");
          if (!isRecord(value) || !isPreview(value.preview)) throw new Error("The preview could not be read.");
          setPreview(value.preview);
        })}>{busy && !preview ? "Checking…" : preview ? "Preview again" : "Preview"}</button>
      </header>
      <p>Copies open Google, Fox Focus and Hermes tasks. Originals stay until you remove them.</p>
      {status ? <p className="migration-status" role="status">
        {status.finishedAt ? "Done" : status.running ? "Copying" : "Waiting to retry"} · {status.counts.succeeded} of {status.counts.total} copied
        {status.counts.failed ? ` · ${status.counts.failed} failed` : ""}{status.counts.unknown ? ` · ${status.counts.unknown} being checked` : ""}
        {!status.finishedAt && !status.running ? <button className="mini-action" type="button" disabled={busy} onClick={() => void act(async () => { await post("/retry"); await load(); })}>Retry now</button> : null}
      </p> : null}
      {preview ? <div className="migration-preview">
        <p><strong>{preview.items.length}</strong> to copy into {projects.length} {projects.length === 1 ? "project" : "projects"}, <strong>{preview.skipped.length}</strong> skipped</p>
        {projects.map(project => {
          const items = preview.items.filter(item => item.projectName === project);
          return <details key={project} open>
            <summary>{project}{items[0]?.createProject ? " · new project" : ""} · {items.length}</summary>
            <ul>{items.map(item => <li key={item.sourceKey}>
              <span>{item.title}</span>
              <small>{sourceLabel[item.source] ?? item.source} · {item.listName}{item.dueOn ? ` · due ${item.dueOn}` : ""}</small>
            </li>)}</ul>
          </details>;
        })}
        {preview.skipped.length ? <details>
          <summary>Skipped · {preview.skipped.length}</summary>
          <ul>{preview.skipped.map(entry => <li key={entry.sourceKey}><span>{entry.title}</span><small>{entry.reason}</small></li>)}</ul>
        </details> : null}
        <div className="migration-approval">
          <button className="secondary-action" type="button" disabled={busy} onClick={() => setPreview(null)}>Discard</button>
          <button className="submit-button" type="button" disabled={busy || !preview.items.length} onClick={() => void act(async () => {
            await post("/approve", { hash: preview.hash });
            setPreview(null);
            await load();
          })}>{busy ? "Approving…" : `Approve and copy ${preview.items.length}`}</button>
        </div>
      </div> : null}
      {error ? <p className="integration-message integration-message--error" role="alert">{error}</p> : null}
    </section>
  );
}

import { useEffect, useState, type FormEvent } from "react";
import { KeyRound } from "lucide-react";
import { connectionSections } from "./connection-sections.ts";
import { isRecord } from "./model.ts";
import { TodoistMigrationPanel } from "./todoist-migration-panel.tsx";
import "./connections.css";

type ApiProvider = "todoist" | "linear";
type Summary = { provider: ApiProvider; connected: boolean; source: "environment" | "saved" | null; connectedAt: string | null; canSave: boolean };

const providers: Record<ApiProvider, { name: string; keyUrl: string; keyHint: string }> = {
  todoist: { name: "Todoist", keyUrl: "https://app.todoist.com/app/settings/integrations/developer", keyHint: "Settings › Integrations › Developer" },
  linear: { name: "Linear", keyUrl: "https://linear.app/settings/account/security", keyHint: "Settings › Security & access › API keys" },
};

function isSummary(value: unknown): value is Summary {
  return isRecord(value) && (value.provider === "todoist" || value.provider === "linear") &&
    typeof value.connected === "boolean" && typeof value.canSave === "boolean" &&
    (value.source === null || value.source === "environment" || value.source === "saved") &&
    (value.connectedAt === null || typeof value.connectedAt === "string");
}

async function errorFrom(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.error === "string") return body.error;
  } catch {}
  return `Fox Focus answered ${response.status}`;
}

// the key goes to the server once and is never read back. The browser only ever sees whether it exists
export function ApiConnections({ onChanged }: { onChanged: () => void }) {
  const [summaries, setSummaries] = useState<Summary[] | null>(null);
  const [editing, setEditing] = useState<ApiProvider | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<ApiProvider | null>(null);
  const [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);

  async function load() {
    try {
      const response = await fetch("/api/v1/connections", { headers: { Accept: "application/json" } });
      const body: unknown = response.ok ? await response.json() : null;
      setSummaries(isRecord(body) && Array.isArray(body.connections) ? body.connections.filter(isSummary) : []);
    } catch {
      setSummaries([]);
    }
  }

  useEffect(() => { void load(); }, []);

  async function connect(event: FormEvent, provider: ApiProvider) {
    event.preventDefault();
    setBusy(provider);
    setNotice(null);
    try {
      const response = await fetch(`/api/v1/connections/${provider}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ token: key }),
      });
      if (!response.ok) {
        setNotice({ text: await errorFrom(response), failed: true });
        return;
      }
      setKey("");
      setEditing(null);
      setNotice({ text: `${providers[provider].name} connected.`, failed: false });
      await load();
      onChanged();
    } catch {
      setNotice({ text: "Fox Focus could not be reached. Nothing was saved.", failed: true });
    } finally {
      setBusy(null);
    }
  }

  async function disconnect(provider: ApiProvider) {
    setBusy(provider);
    try {
      const response = await fetch(`/api/v1/connections/${provider}/disconnect`, { method: "POST", headers: { Accept: "application/json" } });
      setNotice(response.ok ? { text: `${providers[provider].name} disconnected. Its imported tasks stay until you reconnect.`, failed: false } : { text: await errorFrom(response), failed: true });
      await load();
      onChanged();
    } finally {
      setBusy(null);
    }
  }

  if (!summaries?.length) return null;
  return (
    <section className="api-connections" id="task-source-keys" aria-labelledby="api-connections-heading">
      <h3 id="api-connections-heading">{connectionSections["task-source-keys"].title}</h3>
      {summaries.map(summary => {
        const provider = providers[summary.provider];
        return <article className="integration-record api-connection" key={summary.provider}>
          <span>
            <strong>{provider.name}</strong>
            <small>{summary.source === "environment" ? "Connected by server config" : summary.connected ? "Connected" : summary.canSave ? "Not connected" : "Needs a server key file"}</small>
          </span>
          {summary.source === "saved" ? <button className="mini-action" type="button" disabled={busy !== null} onClick={() => void disconnect(summary.provider)}>Disconnect</button>
            : !summary.connected && summary.canSave && editing !== summary.provider ? <button className="secondary-action" type="button" disabled={busy !== null} onClick={() => { setEditing(summary.provider); setKey(""); }}><KeyRound size={13} /> Connect</button>
            : null}
          {editing === summary.provider ? <form className="api-connection-form" onSubmit={event => void connect(event, summary.provider)}>
            <label className="field field--full">
              <span>API key · <a href={provider.keyUrl} target="_blank" rel="noreferrer">{provider.keyHint}</a></span>
              <input type="password" autoComplete="off" spellCheck={false} required minLength={8} value={key} onChange={event => setKey(event.target.value)} autoFocus />
            </label>
            <div>
              <button className="secondary-action" type="button" disabled={busy !== null} onClick={() => { setEditing(null); setKey(""); }}>Cancel</button>
              <button className="submit-button" type="submit" disabled={busy !== null || key.trim().length < 8}>{busy === summary.provider ? "Checking…" : "Connect"}</button>
            </div>
          </form> : null}
        </article>;
      })}
      {summaries.some(summary => summary.provider === "todoist" && summary.connected) ? <TodoistMigrationPanel /> : null}
      {notice ? <p className={`integration-message${notice.failed ? " integration-message--error" : ""}`} role="status">{notice.text}</p> : null}
    </section>
  );
}

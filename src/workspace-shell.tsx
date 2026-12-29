import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";

export function PaneHeader({ eyebrow, title, action }: { eyebrow: string; title: string; action?: ReactNode }) {
  return (
    <header className="pane-header">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h2>{title}</h2>
      </div>
      {action}
    </header>
  );
}

export function WorkspaceUnavailable() {
  return (
    <main className="workspace-failure">
      <section className="workspace-failure-card" role="alert" aria-labelledby="workspace-failure-title">
        <span className="workspace-failure-mark" aria-hidden="true">
          <RefreshCw size={18} />
        </span>
        <p className="eyebrow">Connection problem</p>
        <h1 id="workspace-failure-title">Workspace unavailable</h1>
        <p>Fox Focus could not load the server workspace. Nothing was changed.</p>
        <button className="submit-button" type="button" onClick={() => window.location.reload()}>
          <RefreshCw size={14} /> Try again
        </button>
      </section>
    </main>
  );
}

export function DialogFrame({
  title,
  onClose,
  children,
  className = "",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className="overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className={`editor-dialog ${className}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        {children}
      </section>
    </div>
  );
}

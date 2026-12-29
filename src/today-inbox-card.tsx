import { PaneHeader } from "./workspace-shell.tsx";
import { ChevronRight, Inbox, MessageCircleQuestion } from "lucide-react";
import type { AgentQuestion } from "./agent-questions.ts";
import type { InboxItem } from "./model.ts";
import { areaClass } from "./workspace-format.ts";

export function TodayInboxCard({ count, questions, items, loading, failed, onOpen, onOpenItem, onRetry }: {
  count: number;
  questions: AgentQuestion[];
  items: InboxItem[];
  loading: boolean;
  failed: boolean;
  onOpen: () => void;
  onOpenItem: (item: InboxItem) => void;
  onRetry: () => void;
}) {
  const [first] = questions;
  return <section>
    <PaneHeader title={<>Inbox{count ? <span>{count}</span> : null}</>} action={<button className="pane-link" type="button" onClick={onOpen}>Open Inbox <ChevronRight size={14} /></button>} />
    <div className="today-inbox-list">
      {failed ? <p className="today-read-error" role="alert">Inbox couldn’t refresh. <button type="button" onClick={onRetry}>Retry</button></p> : null}
      {first ? <button type="button" onClick={onOpen}><MessageCircleQuestion size={17} /><span><strong>{first.question}</strong><small>{questions.length > 1 ? `${first.agent} asks yes or no · ${questions.length - 1} more waiting` : `${first.agent} asks yes or no`}</small></span></button> : null}
      {items.map(item => <button type="button" key={item.id} onClick={() => onOpenItem(item)}><i className={`area-dot area-dot--${areaClass(item.accent)}`} /><span><strong>{item.title}</strong><small>{item.source}</small></span></button>)}
      {!items.length && !first && !failed ? <div className="today-empty"><Inbox size={17} /><span><strong>{loading ? "Loading Inbox…" : count ? "Open Inbox to review waiting threads" : "Inbox is clear"}</strong></span></div> : null}
    </div>
  </section>;
}

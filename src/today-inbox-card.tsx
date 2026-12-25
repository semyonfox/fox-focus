import { ChevronRight, Inbox, MessageCircleQuestion } from "lucide-react";
import type { AgentQuestion } from "./agent-questions.ts";
import type { InboxItem } from "./model.ts";
import { areaClass } from "./workspace-format.ts";
import { PaneHeader } from "./workspace-shell.tsx";

export function TodayInboxCard({ count, questions, items, onOpen, onOpenItem }: {
  count: number;
  questions: AgentQuestion[];
  items: InboxItem[];
  onOpen: () => void;
  onOpenItem: (item: InboxItem) => void;
}) {
  const [first] = questions;
  return <article className="pane today-card">
    <PaneHeader eyebrow="Needs review" title={count ? `Inbox · ${count}` : "Inbox is clear"} action={<button className="pane-link" type="button" onClick={onOpen}>Open Inbox <ChevronRight size={12} /></button>} />
    <div className="today-inbox-list">
      {first ? <button type="button" onClick={onOpen}><MessageCircleQuestion size={14} /><span><strong>{first.question}</strong><small>{questions.length > 1 ? `${first.agent} asks yes or no · ${questions.length - 1} more waiting` : `${first.agent} asks yes or no`}</small></span><ChevronRight size={14} /></button> : null}
      {items.map((item) => <button type="button" key={item.id} onClick={() => onOpenItem(item)}><i className={`area-dot area-dot--${areaClass(item.accent)}`} /><span><strong>{item.title}</strong><small>{item.source}</small></span><ChevronRight size={14} /></button>)}
      {!items.length && !first ? <div className="today-empty"><Inbox size={17} /><span><strong>Inbox is clear</strong><small>New proposals will appear here.</small></span></div> : null}
    </div>
  </article>;
}

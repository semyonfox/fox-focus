import { type Dispatch, type RefObject, type SetStateAction } from "react";
import { Check, ChevronLeft, ChevronRight, CornerUpLeft, Inbox, ListTodo, MessageSquare, Plus, RefreshCw, Send, Trash2, X } from "lucide-react";
import { AgentQuestions } from "./agent-questions-view.tsx";
import { emailSendUiState, type WorkRowsSnapshot } from "./inbox-client.ts";
import type { Task } from "./model.ts";
import type { ActionRow, DraftRevision, InboxItemRow, Job, JobUpdate, ThreadEntry } from "./row-model.ts";
import { ThreadBoard, ThreadSidebar, type AssistantFilter } from "./thread-sidebar.tsx";
import { ThreadView } from "./thread-view.tsx";
import { inboxStateLabel, jobStateLabel, relativeTime, type WorkThread } from "./work-threads.ts";

type WorkInboxProps = {
  selectedWorkThread: WorkThread | null;
  selectedWorkItem: InboxItemRow | null;
  selectedWorkJob: Job | null;
  selectedWorkDraft: DraftRevision | null;
  selectedWorkUpdates: JobUpdate[];
  selectedWorkIndex: number;
  visibleWorkThreads: WorkThread[];
  workThreads: WorkThread[];
  workRows: WorkRowsSnapshot | null;
  workRowsError: boolean;
  workBusyKey: string | null;
  problemSendInboxIds: ReadonlySet<string>;
  latestSendActionByInbox: ReadonlyMap<string, ActionRow>;
  assistantFilter: AssistantFilter;
  setAssistantFilter: Dispatch<SetStateAction<AssistantFilter>>;
  inboxBoard: boolean;
  setInboxBoard: Dispatch<SetStateAction<boolean>>;
  snoozedOpen: boolean;
  settledOpen: boolean;
  noiseOpen: boolean;
  setSnoozedOpen: Dispatch<SetStateAction<boolean>>;
  setSettledOpen: Dispatch<SetStateAction<boolean>>;
  setNoiseOpen: Dispatch<SetStateAction<boolean>>;
  threadSearch: string;
  setThreadSearch: Dispatch<SetStateAction<string>>;
  workDetailOpen: boolean;
  setWorkDetailOpen: Dispatch<SetStateAction<boolean>>;
  jobReply: string;
  setJobReply: Dispatch<SetStateAction<string>>;
  reviewCount: number;
  onAnswered: () => Promise<void>;
  setRowsRetry: Dispatch<SetStateAction<number>>;
  workThreadRefs: RefObject<Map<string, HTMLButtonElement>>;
  workDetailHeadingRef: RefObject<HTMLHeadingElement | null>;
  selectWorkThread: (thread: WorkThread) => void;
  settleThread: (thread: WorkThread) => void;
  snoozeThread: (thread: WorkThread, until: string | null) => void;
  canSettleThread: (thread: WorkThread) => boolean;
  canSnoozeThread: (thread: WorkThread) => boolean;
  canMutateInboxItem: (item: InboxItemRow) => boolean;
  threadContextLabel: (thread: WorkThread) => string;
  openJobComposer: (input: { title: string; inboxId?: string }) => void;
  openTaskComposer: (task?: Task, inboxRow?: InboxItemRow) => void;
  entriesForJob: (job: Job) => ThreadEntry[] | null;
  threadRetry: (job: Job) => (() => void) | null;
  answerThreadJob: (job: Job, text: string) => void;
  replyThreadJob: (job: Job, text: string) => void;
  settleSelectedJob: (job: Job, outcome: "accepted" | "dropped") => void;
  moveWorkSelection: (delta: number) => void;
  sendWorkItem: (item: InboxItemRow) => void;
  dismissWorkItem: (item: InboxItemRow) => void;
  answerSelectedJob: (job: Job) => void;
  sendBackSelectedJob: (job: Job) => void;
};

export function WorkInboxView(props: WorkInboxProps) {
  const {
    selectedWorkThread, selectedWorkItem, selectedWorkJob, selectedWorkDraft, selectedWorkUpdates, selectedWorkIndex,
    visibleWorkThreads, workThreads, workRows, workRowsError, workBusyKey, problemSendInboxIds, latestSendActionByInbox,
    assistantFilter, setAssistantFilter, inboxBoard, setInboxBoard, snoozedOpen, settledOpen, noiseOpen, setSnoozedOpen,
    setSettledOpen, setNoiseOpen, threadSearch, setThreadSearch, workDetailOpen, setWorkDetailOpen, jobReply, setJobReply,
    reviewCount, onAnswered, setRowsRetry, workThreadRefs, workDetailHeadingRef, selectWorkThread, settleThread, snoozeThread,
    canSettleThread, canSnoozeThread, canMutateInboxItem, threadContextLabel, openJobComposer, openTaskComposer,
    entriesForJob, threadRetry, answerThreadJob, replyThreadJob, settleSelectedJob, moveWorkSelection, sendWorkItem, dismissWorkItem,
    answerSelectedJob, sendBackSelectedJob,
  } = props;
    const actionItem = selectedWorkThread?.kind === "inbox" ? selectedWorkItem : null;
    const problemSend = selectedWorkItem ? problemSendInboxIds.has(selectedWorkItem.id) : false;
    const sendState = selectedWorkItem
      ? emailSendUiState(
          selectedWorkItem,
          selectedWorkDraft,
          latestSendActionByInbox.get(selectedWorkItem.id),
          workRows?.capabilities.emailSendEnabled ?? false,
        )
      : "disabled";
    const detailState = selectedWorkJob
      ? jobStateLabel(selectedWorkJob)
      : selectedWorkItem
        ? inboxStateLabel(selectedWorkItem, sendState)
        : "";
    const itemCanAct = actionItem ? canMutateInboxItem(actionItem) : false;
    const jobBusy = workBusyKey !== null;
    const itemCanAskHermes = Boolean(actionItem && !selectedWorkJob && itemCanAct);
    const itemShowsSendAction = Boolean(actionItem?.source.kind === "email" && selectedWorkDraft && sendState !== "disabled");
    const sendButtonLabel = sendState === "sending"
      ? "Sending"
      : sendState === "reconciling"
        ? "Reconciling"
        : sendState === "unknown"
          ? "Needs reconciliation"
          : sendState === "failed"
            ? "Send failed"
            : "Send";

    const sidebar = <ThreadSidebar
      threads={workThreads}
      assistants={workRows?.capabilities.assistants ?? []}
      filter={assistantFilter}
      onFilter={setAssistantFilter}
      selectedKey={inboxBoard ? null : selectedWorkThread?.key ?? null}
      view={inboxBoard ? "board" : "threads"}
      onView={view => setInboxBoard(view === "board")}
      onSelect={thread => { setInboxBoard(false); selectWorkThread(thread); }}
      onSettle={settleThread}
      onSnooze={snoozeThread}
      canSettle={canSettleThread}
      canSnooze={canSnoozeThread}
      contextLabel={threadContextLabel}
      onNewThread={() => openJobComposer({ title: "" })}
      shelves={{ snoozed: snoozedOpen, settled: settledOpen, noise: noiseOpen }}
      onShelf={shelf => shelf === "snoozed" ? setSnoozedOpen(open => !open) : shelf === "settled" ? setSettledOpen(open => !open) : setNoiseOpen(open => !open)}
      search={threadSearch}
      onSearch={setThreadSearch}
      rowRef={(key, element) => { if (element) workThreadRefs.current.set(key, element); else workThreadRefs.current.delete(key); }}
    />;
    const threadJob = selectedWorkThread?.job && !selectedWorkThread.item ? selectedWorkThread.job : null;

    return <section className="workspace-page workspace-page--review" aria-labelledby="review-heading">
      <header className="workspace-heading"><div><p className="eyebrow">Threads</p><h1 id="review-heading">Inbox</h1><p>{reviewCount ? `${reviewCount} need${reviewCount === 1 ? "s" : ""} you` : "You're caught up"}</p></div><button className="page-primary-action" type="button" onClick={() => openJobComposer({ title: "" })}><Plus size={13} /> New thread</button></header>
      <AgentQuestions questions={workRows?.questions ?? []} onAnswered={onAnswered} />
      <article className="pane review-workspace work-inbox thread-inbox">
        {workRowsError ? <p className="task-sync-note task-sync-note--warning" role="alert"><RefreshCw size={13} /> {workRows ? "Inbox could not refresh. Showing the last loaded state." : "Inbox could not load."} <button type="button" className="mini-action" onClick={() => setRowsRetry(value => value + 1)}>Retry</button></p> : null}
        <div className={`review-workbench thread-workbench${workDetailOpen ? " review-workbench--detail" : ""}${inboxBoard ? " thread-workbench--board" : ""}`}>
          {sidebar}
          {inboxBoard ? <ThreadBoard threads={workThreads} filter={assistantFilter} contextLabel={threadContextLabel}
            onOpen={thread => { setInboxBoard(false); selectWorkThread(thread); }} />
          : threadJob ? <div className="work-thread-detail thread-detail">
            <button className="work-inbox-back" type="button" onClick={() => setWorkDetailOpen(false)}><ChevronLeft size={16} /> Inbox</button>
            <ThreadView key={threadJob.id} job={threadJob} entries={entriesForJob(threadJob)} onRetry={threadRetry(threadJob)} busy={workBusyKey !== null}
              onAnswer={text => answerThreadJob(threadJob, text)} onReply={text => replyThreadJob(threadJob, text)}
              onSettle={() => settleSelectedJob(threadJob, "accepted")} onSnooze={until => selectedWorkThread && snoozeThread(selectedWorkThread, until)} />
          </div>
          : selectedWorkThread ? <section className="work-thread-detail" aria-label={selectedWorkThread.title}>
            <div className="review-queue-nav">
              <button className="work-inbox-back" type="button" onClick={() => setWorkDetailOpen(false)}><ChevronLeft size={16} /> Inbox</button>
              <span>{selectedWorkIndex >= 0 ? `${selectedWorkIndex + 1} of ${visibleWorkThreads.length}` : detailState}</span>
              <div><button type="button" onClick={() => moveWorkSelection(-1)} disabled={selectedWorkIndex <= 0} aria-label="Previous thread"><ChevronLeft size={14} /><b>Previous</b></button><button type="button" onClick={() => moveWorkSelection(1)} disabled={selectedWorkIndex < 0 || selectedWorkIndex >= visibleWorkThreads.length - 1} aria-label="Next thread"><b>Next</b><ChevronRight size={14} /></button></div>
            </div>
            <header className="work-thread-heading">
              <div><span>{selectedWorkThread.source}</span><time dateTime={selectedWorkThread.updatedAt}>{relativeTime(selectedWorkThread.updatedAt)}</time></div>
              <h2 ref={workDetailHeadingRef} tabIndex={-1}>{selectedWorkThread.title}</h2>
              <em className={`work-state work-state--${selectedWorkThread.group}`}>{detailState}</em>
            </header>
            <p className="work-thread-summary">{selectedWorkJob?.instruction ?? selectedWorkItem?.summary}</p>
            {selectedWorkJob?.question ? <blockquote className="job-question"><span>Hermes asks</span>{selectedWorkJob.question}</blockquote> : null}
            {selectedWorkJob?.taskId ? <p className="work-link-note"><ListTodo size={12} /> Linked task</p> : null}
            {problemSend ? <p className="work-warning"><RefreshCw size={12} /> {sendState === "unknown" ? "Send outcome needs reconciliation." : "Send failed and needs review."}</p> : null}
            {selectedWorkDraft ? <section className="reply-preview">
              <header><span>Reply draft</span><em>{selectedWorkDraft.author} · r{selectedWorkDraft.revision}</em></header>
              <dl>
                <div><dt>Account</dt><dd>{selectedWorkDraft.reply.accountId}</dd></div>
                <div><dt>From</dt><dd>{selectedWorkDraft.reply.from}</dd></div>
                <div><dt>To</dt><dd>{selectedWorkDraft.reply.to.join(", ") || "None"}</dd></div>
                {selectedWorkDraft.reply.cc.length ? <div><dt>Cc</dt><dd>{selectedWorkDraft.reply.cc.join(", ")}</dd></div> : null}
                {selectedWorkDraft.reply.bcc.length ? <div><dt>Bcc</dt><dd>{selectedWorkDraft.reply.bcc.join(", ")}</dd></div> : null}
                <div><dt>Subject</dt><dd>{selectedWorkDraft.reply.subject}</dd></div>
                <div><dt>Thread</dt><dd>{selectedWorkDraft.reply.threadId}</dd></div>
                <div><dt>Reply to</dt><dd>{selectedWorkDraft.reply.replyToMessageId}</dd></div>
                <div><dt>In reply to</dt><dd>{selectedWorkDraft.reply.inReplyTo}</dd></div>
                <div><dt>References</dt><dd>{selectedWorkDraft.reply.references.join(" ") || "None"}</dd></div>
              </dl>
              <pre>{selectedWorkDraft.reply.bodyText}</pre>
            </section> : null}
            <section className="job-timeline" aria-label="Updates">
              <header><span>Updates</span><small>{selectedWorkUpdates.length}</small></header>
              {selectedWorkUpdates.map((update: JobUpdate) => <article className={`job-update job-update--${update.author}`} key={`${update.jobId}:${update.seq}`}>
                <i />
                <div><header><strong>{update.author === "hermes" ? "Hermes" : "You"}</strong><span>{update.kind.replace("_", " ")} · {relativeTime(update.at)}</span></header><p>{update.text}</p>{update.url ? <a href={update.url} target="_blank" rel="noreferrer">Open result <ChevronRight size={11} /></a> : null}</div>
              </article>)}
              {!selectedWorkUpdates.length ? <p className="timeline-empty">No updates yet.</p> : null}
            </section>
            {selectedWorkJob?.state === "needs_you" ? <div className="job-response"><label htmlFor="job-reply">One-line answer</label><div><input id="job-reply" maxLength={280} value={jobReply} onChange={(event) => setJobReply(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); answerSelectedJob(selectedWorkJob); } }} /><button className="page-primary-action" type="button" disabled={jobBusy} onClick={() => answerSelectedJob(selectedWorkJob)}>Answer</button></div></div> : null}
            {selectedWorkJob?.state === "review" ? <div className="job-response"><label htmlFor="job-reply">Send-back note</label><div><input id="job-reply" maxLength={280} value={jobReply} onChange={(event) => setJobReply(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); sendBackSelectedJob(selectedWorkJob); } }} /><button className="secondary-action" type="button" disabled={jobBusy} onClick={() => sendBackSelectedJob(selectedWorkJob)}><CornerUpLeft size={12} /> Send back <kbd>b</kbd></button></div></div> : null}
            <footer className="work-thread-actions">
              {actionItem && !selectedWorkJob && actionItem.state !== "resolved" ? <>
                {itemShowsSendAction ? <button className="page-primary-action" type="button" disabled={sendState !== "ready" || jobBusy} onClick={() => sendWorkItem(actionItem)}><Send size={12} /> {sendButtonLabel}</button> : null}
                <button className={itemShowsSendAction ? "secondary-action" : "page-primary-action"} type="button" disabled={!itemCanAskHermes} onClick={() => openJobComposer({ title: actionItem.title, inboxId: actionItem.id })}><MessageSquare size={13} /> Ask Hermes <kbd>h</kbd></button>
                <button className="secondary-action" type="button" disabled={!itemCanAct} onClick={() => selectedWorkThread && settleThread(selectedWorkThread)}><Check size={13} /> Settle <kbd>e</kbd></button>
                <button className="secondary-action" type="button" disabled={!itemCanAct} onClick={() => dismissWorkItem(actionItem)}><X size={13} /> Dismiss <kbd>x</kbd></button>
              </> : null}
              {selectedWorkJob?.state === "review" ? <>
                {selectedWorkItem?.source.kind === "email" && selectedWorkDraft && sendState !== "disabled" ? <button className="page-primary-action" type="button" disabled={sendState !== "ready" || jobBusy} onClick={() => sendWorkItem(selectedWorkItem)}><Send size={12} /> {sendButtonLabel}</button> : null}
                {selectedWorkItem && !selectedWorkItem.taskId ? <button className="secondary-action" type="button" disabled={jobBusy} onClick={() => openTaskComposer(undefined, selectedWorkItem)}><ListTodo size={12} /> Review task</button> : null}
                <button className="secondary-action" type="button" disabled={jobBusy} onClick={() => settleSelectedJob(selectedWorkJob, "accepted")}><Check size={12} /> Settle <kbd>e</kbd></button>
                <button className="danger-button" type="button" disabled={jobBusy} onClick={() => settleSelectedJob(selectedWorkJob, "dropped")}><Trash2 size={12} /> Drop</button>
              </> : null}
            </footer>
          </section> : <section className="work-thread-detail work-thread-detail--empty"><Inbox size={19} /><span>{!workRows ? workRowsError ? "Inbox unavailable. Retry the read." : "Loading Inbox…" : workThreads.length ? "Choose a thread." : "No open threads."}</span></section>}
        </div>
      </article>
    </section>;
}

import { memo, useMemo, useState, type ReactNode } from "react";
import type { ProjectBoard } from "./task-boards.ts";
import "./task-boards.css";

function openCount(board: ProjectBoard) {
  let count = 0;
  for (const column of board.columns) {
    for (const card of column.cards) {
      if (!card.done) count += 1;
    }
  }
  return count;
}

export const TaskBoards = memo(function TaskBoards({
  layout, onLayout, boards, busyIds, onOpenTask, onToggleTask, onOpenHermes, children,
}: {
  layout: "list" | "board";
  onLayout: (layout: "list" | "board") => void;
  boards: readonly ProjectBoard[];
  busyIds: ReadonlySet<string>;
  onOpenTask: (id: string) => void;
  onToggleTask: (id: string) => void;
  onOpenHermes: (id: string) => void;
  children: ReactNode;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const selected = boards.find(board => board.id === picked) ?? boards[0] ?? null;
  const boardMeta = useMemo(() => {
    const nameCounts = new Map<string, number>();
    for (const board of boards) nameCounts.set(board.name, (nameCounts.get(board.name) ?? 0) + 1);
    return boards.map(board => ({
      board,
      label: (nameCounts.get(board.name) ?? 0) > 1 ? `${board.name} · ${board.source}` : board.name,
      open: openCount(board),
    }));
  }, [boards]);

  return (
    <div className="boards">
      <div className="boards-switch" role="group" aria-label="Task layout">
        <button type="button" aria-pressed={layout === "board"} onClick={() => onLayout("board")}>Boards</button>
        <button type="button" aria-pressed={layout === "list"} onClick={() => onLayout("list")}>List</button>
      </div>
      {layout === "list" ? children : selected ? (
        <>
          <div className="boards-projects" role="tablist" aria-label="Projects">
            {boardMeta.map(({ board, label, open }) => (
              <button className={board.id === selected.id ? "boards-project boards-project--on" : "boards-project"} type="button" role="tab" aria-selected={board.id === selected.id} key={board.id} onClick={() => setPicked(board.id)}>
                {label}<span>{open}</span>
              </button>
            ))}
          </div>
          <div className="boards-columns">
            {selected.columns.map(column => (
              <section className="boards-column" key={column.name} aria-label={column.name}>
                <header><h3>{column.name}</h3><span>{column.cards.length}</span></header>
                <div className="boards-cards">
                  {column.cards.length === 0 ? <p className="boards-empty">Nothing in this column</p> : column.cards.map(card => (
                    <article className={`boards-card${card.done ? " boards-card--done" : ""}${card.taskId && busyIds.has(card.taskId) ? " boards-card--busy" : ""}`} key={card.key} aria-busy={card.taskId ? busyIds.has(card.taskId) : undefined}>
                      {card.canToggle && card.taskId ? (
                        <button className="boards-check" type="button" aria-label={`${card.done ? "Reopen" : "Complete"} ${card.title}`} disabled={busyIds.has(card.taskId)} onClick={() => { if (card.taskId) onToggleTask(card.taskId); }}><span>{card.done ? "✓" : ""}</span></button>
                      ) : <span className="boards-check boards-check--idle" aria-hidden="true" />}
                      {card.href ? (
                        <a href={card.href} target="_blank" rel="noreferrer"><strong className={card.done ? "boards-title--done" : undefined}>{card.title}</strong>{card.detail ? <small className={card.overdue ? "boards-overdue" : undefined}>{card.detail}</small> : null}</a>
                      ) : (
                        <button className="boards-open" type="button" onClick={() => { if (card.taskId) onOpenTask(card.taskId); else if (card.hermesId) onOpenHermes(card.hermesId); }}>
                          <strong className={card.done ? "boards-title--done" : undefined}>{card.title}</strong>
                          {card.detail ? <small className={card.overdue ? "boards-overdue" : undefined}>{card.detail}</small> : null}
                        </button>
                      )}
                    </article>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </>
      ) : children}
    </div>
  );
});

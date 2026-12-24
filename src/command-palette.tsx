import { useMemo, useState, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { commandSearch, type Command } from "./command-search.ts";
import { DialogFrame } from "./workspace-shell.tsx";

const mostShown = 30;

export function CommandPalette({ commandsFor, onRun, onClose }: {
  commandsFor: () => Command[];
  onRun: (command: Command) => void;
  onClose: () => void;
}) {
  // read once on opening, so the list never shifts under the person choosing
  const [commands] = useState(commandsFor);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const search = useMemo(() => commandSearch(commands), [commands]);
  const typed = query.trim();
  const { results, closest } = useMemo(
    () => typed ? search(typed) : { results: commands.filter((command) => !command.typedOnly), closest: false },
    [commands, search, typed],
  );
  const shown = results.slice(0, mostShown);
  const current = shown[active] ?? shown[0];

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && current) { event.preventDefault(); onRun(current); return; }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step || !shown.length) return;
    event.preventDefault();
    const next = (active + step + shown.length) % shown.length;
    setActive(next);
    document.getElementById(`command-${next}`)?.scrollIntoView({ block: "nearest" });
  }

  return <DialogFrame title="Search Fox Focus" onClose={onClose} className="command-palette">
    <div className="command-palette-search">
      <Search size={16} aria-hidden />
      <input data-autofocus="true" type="text" role="combobox" aria-expanded aria-autocomplete="list" aria-controls="command-results"
        aria-activedescendant={current ? `command-${shown.indexOf(current)}` : undefined} aria-label="Search views, settings, actions and tasks"
        placeholder="Search views, settings and tasks" enterKeyHint="go" autoComplete="off" maxLength={100}
        value={query} onChange={(event) => { setQuery(event.target.value); setActive(0); }} onKeyDown={onKeyDown} />
      <button className="close-composer" type="button" onClick={onClose} aria-label="Close search"><X size={17} /></button>
    </div>
    <p className={closest ? "command-palette-note" : "sr-only"} role="status">{closest ? `Nothing matches “${typed}”. These are the closest.` : `${shown.length} results`}</p>
    <ul id="command-results" role="listbox" aria-label="Results">
      {shown.map((command, index) => <li key={command.id} id={`command-${index}`} role="option" aria-selected={command === current}
        onMouseMove={() => setActive(index)} onClick={() => onRun(command)}>
        <span>{command.name}</span><small>{command.group}</small>
      </li>)}
    </ul>
  </DialogFrame>;
}

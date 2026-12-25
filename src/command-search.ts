export type Command = {
  id: string;
  name: string;
  /** where it lives, shown beside the name */
  group: "Go to" | "Actions" | "Tasks view" | "Calendar view" | "Inbox view" | "Assistants" | "Connections" | "Tasks" | "Questions";
  /** what people say when they want it. saved tasks have none */
  examples?: readonly string[];
  /** hidden until something is typed, so the opening list stays short */
  typedOnly?: boolean;
  run: () => void;
};

const filler = new Set(
  "a an and the of for on in at to from with can could do does did have has how i im ive is it its are am be my our me we us what whats when where who that this see show some please want need get got gotten go going make made give let something someone you your".split(" "),
);

function words(value: string): string[] {
  return value.normalize("NFD").replace(/[\p{M}'’]/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function withoutFiller(all: string[]): string[] {
  const meaningful = all.filter((word) => !filler.has(word));
  return meaningful.length ? meaningful : all;
}

/** counts swapped neighbours as one edit, like "calednar" */
function edits(a: string, b: string): number {
  let before: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], before[j - 2] + 1);
    }
    before = row;
    row = next;
  }
  return row[b.length];
}

const sureScore = 0.5;

/** finds commands and tasks by name, by what they are for, and with small typos */
export function commandSearch(commands: readonly Command[]): (query: string) => { results: Command[]; closest: boolean } {
  const rows = commands.map((command) => {
    const name = new Set(words(command.name));
    return { command, name, all: new Set([...name, ...words(`${command.group} ${command.examples?.join(" ") ?? ""}`)]) };
  });
  const uses = new Map<string, number>();
  for (const { all } of rows) for (const word of all) uses.set(word, (uses.get(word) ?? 0) + 1);
  const vocabulary = [...uses.keys()];
  const weight = (term: string) => Math.log(1 + rows.length / (uses.get(term) ?? 1));

  function repair(term: string): string {
    // numbers are never typos, so 2025 can't find 2026
    if (term.length < 4 || /\d/.test(term) || vocabulary.some((word) => word.startsWith(term))) return term;
    const allowed = term.length > 7 ? 2 : 1;
    let best = term;
    let distance = allowed + 1;
    for (const word of vocabulary) {
      if (Math.abs(word.length - term.length) > allowed) continue;
      const found = edits(term, word);
      if (found < distance) [best, distance] = [word, found];
    }
    return best;
  }

  const near = (set: Set<string>, term: string) => [...set].some((word) =>
    (term.length > 2 && word.startsWith(term)) || (word.length > 3 && term.startsWith(word)));

  return (query) => {
    const terms = withoutFiller(words(query).map(repair));
    const possible = terms.reduce((sum, term) => sum + weight(term), 0) || 1;
    const typed = query.trim().toLowerCase();
    const ranked = rows.map(({ command, name, all }) => {
      const strength = (term: string) => name.has(term) ? 1 : all.has(term) || near(name, term) ? 0.8 : near(all, term) ? 0.5 : 0;
      const found = terms.reduce((sum, term) => sum + strength(term) * weight(term), 0);
      const starts = ` ${command.name.toLowerCase()}`.includes(` ${typed}`);
      return { command, score: found / possible + (starts ? 1 : 0) + (command.examples && found ? 0.2 : 0) };
    }).sort((first, second) => second.score - first.score);
    const sure = ranked.filter(({ score }) => score >= sureScore);
    if (sure.length) return { results: sure.map(({ command }) => command), closest: false };
    return { results: ranked.filter(({ command }) => command.examples).slice(0, 3).map(({ command }) => command), closest: true };
  };
}

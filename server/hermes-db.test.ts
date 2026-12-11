import assert from "node:assert/strict";
import {
    chmodSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openHermesDatabase } from "./hermes-db.ts";

function boardFile(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), "fox-hermes-db-"));
    const path = join(dir, "kanban.db");
    const db = new DatabaseSync(path);
    db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE tasks (id TEXT PRIMARY KEY); INSERT INTO tasks VALUES ('t_1');",
    );
    db.close();
    return { dir, path };
}

// Fox Focus must never write the Hermes database, so every handle on it is read-only
test("opens the Hermes database read-only and nothing else opens SQLite", () => {
    const dir = new URL("./", import.meta.url);
    for (const file of readdirSync(dir).filter(
        (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    )) {
        const opens = [
            ...readFileSync(new URL(file, dir), "utf8").matchAll(
                /new DatabaseSync\(([^)]*)\)/g,
            ),
        ].map((match) => match[1]);
        if (file === "store.ts") continue;
        if (file === "hermes-db.ts") {
            assert.ok(opens.some((args) => /dbPath/.test(args) && /readOnly:\s*true/.test(args)));
            for (const args of opens) {
                if (/dbPath/.test(args)) assert.match(args, /readOnly:\s*true/);
                else assert.match(args, /copy/);
            }
        } else {
            assert.deepEqual(opens, [], file);
        }
    }
});

test("opens a writable board directly", () => {
    const { dir, path } = boardFile();
    try {
        const opened = openHermesDatabase(path);
        try {
            assert.equal(
                opened.db.prepare("SELECT COUNT(*) AS total FROM tasks").get()
                    ?.total,
                1,
            );
        } finally {
            opened.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "reads a board on a read-only mount through a snapshot copy",
    { skip: process.getuid?.() === 0 },
    () => {
        const { dir, path } = boardFile();
        try {
            chmodSync(dir, 0o555);
            const opened = openHermesDatabase(path);
            try {
                assert.equal(
                    opened.db
                        .prepare("SELECT COUNT(*) AS total FROM tasks")
                        .get()?.total,
                    1,
                );
            } finally {
                opened.close();
            }
        } finally {
            chmodSync(dir, 0o755);
            rmSync(dir, { recursive: true, force: true });
        }
    },
);

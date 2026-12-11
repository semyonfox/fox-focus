import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// a read-only mount cannot create the wal index, so fall back to a private snapshot copy
export function openHermesDatabase(dbPath: string): {
    db: DatabaseSync;
    close: () => void;
} {
    try {
        const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2_000 });
        try {
            db.prepare("PRAGMA journal_mode").get();
            return { db, close: () => db.close() };
        } catch (error) {
            db.close();
            throw error;
        }
    } catch {
        const dir = mkdtempSync(join(tmpdir(), "fox-focus-hermes-"));
        try {
            const copy = join(dir, "kanban.db");
            copyFileSync(dbPath, copy);
            for (const suffix of ["-wal", "-shm"]) {
                try {
                    copyFileSync(`${dbPath}${suffix}`, `${copy}${suffix}`);
                } catch {}
            }
            // the copy is writable, so it is moved out of wal mode and can then be read without a shm file
            const prepare = new DatabaseSync(copy);
            try {
                prepare.exec("PRAGMA journal_mode=DELETE;");
            } finally {
                prepare.close();
            }
            const db = new DatabaseSync(copy, {
                readOnly: true,
                timeout: 2_000,
            });
            return {
                db,
                close: () => {
                    db.close();
                    rmSync(dir, { recursive: true, force: true });
                },
            };
        } catch (error) {
            rmSync(dir, { recursive: true, force: true });
            throw error;
        }
    }
}

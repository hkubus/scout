import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqliteDatabase } from "./sqlite";

export type JournalEntry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};

export type MigrationJournal = {
  version: string;
  dialect: string;
  entries: JournalEntry[];
};

export function readMigrationJournal(migrationsDir: string): MigrationJournal {
  return JSON.parse(readFileSync(join(migrationsDir, "meta/_journal.json"), "utf8")) as MigrationJournal;
}

/**
 * Drizzle-compatible SQLite migration runner.
 * Mirrors drizzle-orm's sqlite-core dialect migration format (`__drizzle_migrations`), but acquires
 * `BEGIN IMMEDIATE` before reading `MAX(created_at)` so two processes starting together never race.
 */
export function runDrizzleMigrations(sqlite: SqliteDatabase, migrationsDir: string): number {
  const journal = readMigrationJournal(migrationsDir);
  const files = journal.entries.map((entry) => {
    const sqlText = readFileSync(join(migrationsDir, `${entry.tag}.sql`), "utf8");
    const hash = createHash("sha256").update(sqlText).digest("hex");
    const statements = sqlText
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return { entry, hash, statements };
  });

  let appliedNow = 0;
  sqlite
    .transaction(() => {
      sqlite.exec(
        'CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
      );
      const last = sqlite
        .query<{ created_at: number | null }>("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
        .get();
      const lastWhen = last?.created_at != null ? Number(last.created_at) : -Infinity;
      const insert = sqlite.prepare('INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?1, ?2)');

      for (const { entry, hash, statements } of files) {
        if (entry.when <= lastWhen) continue;
        for (const stmt of statements) {
          sqlite.exec(stmt);
        }
        insert.run(hash, entry.when);
        appliedNow++;
      }
    })
    .immediate();

  return appliedNow;
}

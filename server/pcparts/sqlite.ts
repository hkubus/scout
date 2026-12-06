import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

export type SqliteRunResult = {
  changes: number;
  lastInsertRowid: number | bigint;
};

export type SqliteOpenOptions = {
  readonly?: boolean;
  create?: boolean;
};

const MAX_CACHED_STATEMENTS = 256;

function toPlainObject<T>(row: T): T {
  if (row !== null && typeof row === "object" && !Array.isArray(row) && Object.getPrototypeOf(row) === null) {
    return Object.assign({}, row);
  }
  return row;
}

function assertBindParams(params: readonly unknown[]): void {
  for (const p of params) {
    if (typeof p === "boolean" || p === undefined) {
      throw new TypeError(`Cannot bind ${typeof p} parameter to SQLite statement`);
    }
  }
}

/**
 * Statement wrapper over node:sqlite StatementSync matching the subset of bun:sqlite's Statement
 * used by the pcparts engine and Drizzle's SQLiteBunSession.
 */
export class SqliteStatement<ReturnType = unknown, Params extends readonly unknown[] = readonly unknown[]> {
  private readonly raw: StatementSync;

  constructor(raw: StatementSync) {
    this.raw = raw;
  }

  get(...params: Params): ReturnType | null {
    assertBindParams(params);
    const row = this.raw.get(...(params as unknown as SQLInputValue[]));
    if (row === undefined) return null;
    return toPlainObject(row) as ReturnType;
  }

  all(...params: Params): ReturnType[] {
    assertBindParams(params);
    const rows = this.raw.all(...(params as unknown as SQLInputValue[])) as unknown[];
    for (let i = 0; i < rows.length; i++) {
      rows[i] = toPlainObject(rows[i]);
    }
    return rows as ReturnType[];
  }

  run(...params: Params): SqliteRunResult {
    assertBindParams(params);
    const res = this.raw.run(...(params as unknown as SQLInputValue[]));
    return {
      changes: Number(res.changes),
      lastInsertRowid: res.lastInsertRowid,
    };
  }

  values(...params: Params): unknown[][] {
    assertBindParams(params);
    const rawAny = this.raw as StatementSync & { setReturnArrays?: (enabled: boolean) => void };
    if (typeof rawAny.setReturnArrays === "function") {
      rawAny.setReturnArrays(true);
      try {
        return rawAny.all(...(params as unknown as SQLInputValue[])) as unknown as unknown[][];
      } finally {
        rawAny.setReturnArrays(false);
      }
    }
    const rawRows = this.raw.all(...(params as unknown as SQLInputValue[]));
    return rawRows.map((r) => Object.values(r as Record<string, unknown>));
  }

  *iterate(...params: Params): IterableIterator<ReturnType> {
    assertBindParams(params);
    for (const row of this.raw.iterate(...(params as unknown as SQLInputValue[]))) {
      yield toPlainObject(row) as ReturnType;
    }
  }

  finalize(): void {
    // node:sqlite statements are GC-managed; no-op for bun:sqlite compatibility.
  }
}

export type SqliteTransactionFn<Args extends unknown[], Result> = ((...args: Args) => Result) & {
  deferred: (...args: Args) => Result;
  immediate: (...args: Args) => Result;
  exclusive: (...args: Args) => Result;
};

/**
 * Database wrapper over node:sqlite DatabaseSync matching the bun:sqlite client API used by
 * the ported olxdemon core, worker, web queries, and Drizzle's SQLiteBunSession.
 */
export class SqliteDatabase {
  readonly raw: DatabaseSync;
  readonly filename: string;
  readonly path: string;
  private readonly queryCache = new Map<string, SqliteStatement<unknown, readonly unknown[]>>();
  private txDepth = 0;

  constructor(filename: string, opts: SqliteOpenOptions = {}) {
    this.filename = filename;
    this.path = filename;
    this.raw = new DatabaseSync(filename, {
      readOnly: Boolean(opts.readonly),
    });
  }

  query<ReturnType = unknown, Params extends readonly unknown[] = readonly unknown[]>(
    sql: string,
  ): SqliteStatement<ReturnType, Params> {
    const existing = this.queryCache.get(sql);
    if (existing) {
      // LRU promotion: keep hot statements from being evicted by one-off queries.
      this.queryCache.delete(sql);
      this.queryCache.set(sql, existing);
      return existing as SqliteStatement<ReturnType, Params>;
    }
    const stmt = new SqliteStatement<ReturnType, Params>(this.raw.prepare(sql));
    if (this.queryCache.size >= MAX_CACHED_STATEMENTS) {
      const oldest = this.queryCache.keys().next().value;
      if (oldest !== undefined) this.queryCache.delete(oldest);
    }
    this.queryCache.set(sql, stmt as SqliteStatement<unknown, readonly unknown[]>);
    return stmt;
  }

  prepare<ReturnType = unknown, Params extends readonly unknown[] = readonly unknown[]>(
    sql: string,
  ): SqliteStatement<ReturnType, Params> {
    // Drizzle's SQLiteBunSession calls prepare() on every query; reuse cached
    // statements for reasonably-sized SQL while leaving huge dynamic IN-lists uncached.
    if (sql.length <= 2048) return this.query<ReturnType, Params>(sql);
    return new SqliteStatement<ReturnType, Params>(this.raw.prepare(sql));
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  run(sql: string, ...params: unknown[]): SqliteRunResult {
    return this.prepare(sql).run(...params);
  }

  transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): SqliteTransactionFn<Args, Result> {
    const runWith = (mode: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE", args: Args): Result => {
      const depth = this.txDepth;
      const sp = depth > 0 ? `sp_${depth}` : null;
      this.txDepth = depth + 1;
      if (sp) this.raw.exec(`SAVEPOINT ${sp}`);
      else this.raw.exec(`BEGIN ${mode}`);
      try {
        const result = fn(...args);
        if (sp) this.raw.exec(`RELEASE SAVEPOINT ${sp}`);
        else this.raw.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          if (sp) {
            this.raw.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            this.raw.exec(`RELEASE SAVEPOINT ${sp}`);
          } else {
            this.raw.exec("ROLLBACK");
          }
        } catch {
          // Ignore rollback failure when SQLite already rolled back (e.g. ON CONFLICT ROLLBACK / busy).
        }
        throw err;
      } finally {
        this.txDepth = depth;
      }
    };

    const tx = ((...args: Args) => runWith("DEFERRED", args)) as SqliteTransactionFn<Args, Result>;
    tx.deferred = (...args: Args) => runWith("DEFERRED", args);
    tx.immediate = (...args: Args) => runWith("IMMEDIATE", args);
    tx.exclusive = (...args: Args) => runWith("EXCLUSIVE", args);
    return tx;
  }

  close(): void {
    this.queryCache.clear();
    this.raw.close();
  }
}

/**
 * Is this SQLite's "locked by another connection" error (SQLITE_BUSY / SQLITE_LOCKED)?
 * Checks errcode (5 = SQLITE_BUSY, 6 = SQLITE_LOCKED), code, and message across cause chains.
 */
export function isBusyError(e: unknown): boolean {
  let err: unknown = e;
  for (let depth = 0; depth < 4 && err != null; depth++) {
    const rec = err as { code?: unknown; errcode?: unknown; message?: unknown; cause?: unknown };
    const msg = String(rec.message ?? err);
    if (
      rec.code === "SQLITE_BUSY" ||
      rec.code === "SQLITE_LOCKED" ||
      rec.errcode === 5 ||
      rec.errcode === 6 ||
      /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg)
    ) {
      return true;
    }
    err = typeof err === "object" ? rec.cause : undefined;
  }
  return false;
}

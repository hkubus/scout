import type { SqliteDatabase, SqliteStatement } from "./sqlite";

/**
 * The data epoch: a single-row counter (`data_epoch`, migration 0004) that the worker bumps when
 * the data *means* something new — a persisted sweep slice, the end of a sweep, a batch of
 * classifications, a stats run that wrote rows, a maintenance CLI.
 */
export type EpochState = {
  epoch: number;
  statsVersion: number;
  statsAt: string | null;
  at: string;
};

export const NO_EPOCH: Readonly<EpochState> = Object.freeze({ epoch: 0, statsVersion: 0, statsAt: null, at: "" });

type Row = { epoch: number; stats_version: number; stats_at: string | null; at: string };

const READ_SQL = "SELECT epoch, stats_version, stats_at, at FROM data_epoch WHERE id = 1";
const BUMP_SQL = `INSERT INTO data_epoch (id, epoch, stats_version, stats_at, at)
  VALUES (1, 1, ?1, ?2, ?3)
  ON CONFLICT(id) DO UPDATE SET
    epoch = epoch + 1,
    at = excluded.at,
    stats_version = CASE WHEN ?1 THEN stats_version + 1 ELSE stats_version END,
    stats_at = CASE WHEN ?1 THEN excluded.stats_at ELSE stats_at END
  RETURNING epoch, stats_version, stats_at, at`;

const reads = new WeakMap<SqliteDatabase, SqliteStatement<Row, []>>();
const bumps = new WeakMap<SqliteDatabase, SqliteStatement<Row, [number, string | null, string]>>();

const toState = (r: Row | null | undefined): EpochState =>
  r ? { epoch: Number(r.epoch), statsVersion: Number(r.stats_version), statsAt: r.stats_at ?? null, at: r.at ?? "" } : { ...NO_EPOCH };

const missingTable = (e: unknown) => /no such table/i.test(String((e as { message?: string } | null)?.message ?? e));

export function readEpoch(sqlite: SqliteDatabase): EpochState {
  let st = reads.get(sqlite);
  if (!st) {
    try {
      st = sqlite.query<Row, []>(READ_SQL);
    } catch (e) {
      if (missingTable(e)) return { ...NO_EPOCH };
      throw e;
    }
    reads.set(sqlite, st);
  }
  try {
    return toState(st.get());
  } catch (e) {
    if (missingTable(e)) {
      reads.delete(sqlite);
      return { ...NO_EPOCH };
    }
    throw e;
  }
}

export type BumpOptions = {
  stats?: boolean;
  at?: string;
};

export function bumpEpoch(sqlite: SqliteDatabase, opts: BumpOptions = {}): EpochState {
  let st = bumps.get(sqlite);
  if (!st) bumps.set(sqlite, (st = sqlite.query<Row, [number, string | null, string]>(BUMP_SQL)));
  const at = opts.at ?? new Date().toISOString();
  return toState(st.get(opts.stats ? 1 : 0, opts.stats ? at : null, at));
}

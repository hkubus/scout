import type { SqliteDatabase } from "./sqlite";

/**
 * Observation payloads, stored once.
 */
export const PAYLOAD_KINDS = ["new", "change", "reappeared"] as const;
export type PayloadKind = (typeof PAYLOAD_KINDS)[number];

/** `('new','change','reappeared')`, for SQL. */
export const PAYLOAD_KINDS_SQL = `(${PAYLOAD_KINDS.map((k) => `'${k}'`).join(",")})`;

export const isPayloadKind = (kind: string): kind is PayloadKind => (PAYLOAD_KINDS as readonly string[]).includes(kind);

export const OBSERVATION_PAYLOAD_SQL = `COALESCE(o.raw, CASE WHEN o.kind IN ${PAYLOAD_KINDS_SQL} AND o.id = (
    SELECT MAX(x.id) FROM observations x WHERE x.listing_id = o.listing_id AND x.kind IN ${PAYLOAD_KINDS_SQL}
  ) THEN (SELECT l.raw FROM listings l WHERE l.id = o.listing_id) END)`;

export type ObservationWithPayload = {
  id: number;
  listingId: number;
  sweepId: number | null;
  observedAt: string;
  kind: string;
  priceValue: number | null;
  title: string | null;
  payload: string | null;
};

type Row = {
  id: number;
  listing_id: number;
  sweep_id: number | null;
  observed_at: string;
  kind: string;
  price_value: number | null;
  title: string | null;
  payload: string | null;
};

const SELECT = `SELECT o.id, o.listing_id, o.sweep_id, o.observed_at, o.kind, o.price_value, o.title,
       ${OBSERVATION_PAYLOAD_SQL} AS payload
  FROM observations o`;

const toObs = (r: Row): ObservationWithPayload => ({
  id: r.id,
  listingId: r.listing_id,
  sweepId: r.sweep_id,
  observedAt: r.observed_at,
  kind: r.kind,
  priceValue: r.price_value,
  title: r.title,
  payload: r.payload,
});

export function observationPayload(sqlite: SqliteDatabase, observationId: number): ObservationWithPayload | null {
  const r = sqlite.query<Row, [number]>(`${SELECT} WHERE o.id = ?`).get(observationId);
  return r ? toObs(r) : null;
}

export function listingHistory(sqlite: SqliteDatabase, listingId: number): ObservationWithPayload[] {
  return sqlite.query<Row, [number]>(`${SELECT} WHERE o.listing_id = ? ORDER BY o.id`).all(listingId).map(toObs);
}

export function fillSupersededPayload(sqlite: SqliteDatabase, listingId: number): boolean {
  const r = sqlite
    .query<unknown, [number]>(
      `UPDATE observations SET raw = (SELECT raw FROM listings WHERE id = ?1)
        WHERE id = (SELECT MAX(id) FROM observations WHERE listing_id = ?1 AND kind IN ${PAYLOAD_KINDS_SQL})
          AND raw IS NULL`,
    )
    .run(listingId);
  return r.changes > 0;
}

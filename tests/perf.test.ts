import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, optimizeDatabase } from '../server/db';
import { FlipStore } from '../server/flips';
import { ScoutService } from '../server/service';
import { openDb, shrinkMemory, incrementalVacuum } from '../server/pcparts/db';
import { pruneHistory } from '../server/pcparts/compact';
import { LocalPcpartsSource } from '../server/pcparts/reference';
import { bumpEpoch } from '../server/pcparts/epoch';
import { unloadLocalClassifier } from '../server/pcparts/localClassifier';

function scoutFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'scout-perf-test-'));
  const path = join(dir, 'scout.sqlite');
  const db = openDatabase(path);
  const service = new ScoutService(db, () => {}, { suggestVariantGroups: async () => [] });
  const flips = new FlipStore(db);
  return {
    dir,
    path,
    db,
    service,
    flips,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('scout.sqlite opens with tuned PRAGMAs, incremental auto_vacuum, and composite perf indexes', () => {
  const ctx = scoutFixture();
  try {
    const p = (name: string) => Object.values(ctx.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
    assert.equal(p('journal_mode'), 'wal');
    assert.equal(p('synchronous'), 1); // NORMAL
    assert.equal(p('temp_store'), 2); // MEMORY
    assert.equal(p('auto_vacuum'), 2); // INCREMENTAL on fresh DB
    assert.ok(Number(p('cache_size')) <= -16000);
    assert.ok(Number(p('mmap_size')) > 0);

    const plan = (sql: string) =>
      (ctx.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join(' | ');
    assert.match(plan("SELECT id FROM jev_shadow_log WHERE task = 'verification' AND input_hash = 'abc' ORDER BY created_at DESC, id DESC LIMIT 5"), /jev_shadow_log_task_hash/);
    assert.match(plan('SELECT id FROM watch_listings WHERE listing_id = 1 ORDER BY last_seen_at DESC, id DESC LIMIT 1'), /watch_listings_listing/);
    assert.match(plan('SELECT COUNT(*) FROM market_price_observations WHERE market_listing_id = 1 AND version_id IS ?'), /market_price_obs_listing_version/);
    assert.ok(ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'flips_open_key'").get());
    assert.match(plan('SELECT listing_key FROM flips WHERE sold_on IS NULL AND listing_key IS NOT NULL'), /USING (?:COVERING )?INDEX (?:flips_open_key|flips_sold_on)/);

    // optimizeDatabase runs cleanly without error.
    optimizeDatabase(ctx.db, { incrementalVacuumPages: 100 });
  } finally {
    ctx.close();
  }
});

test('read caches invalidate immediately on writes (including direct SQL mutations)', () => {
  const ctx = scoutFixture();
  try {
    const now = new Date().toISOString();
    ctx.service.createMarketWatch({
      id: 'mw-1',
      name: 'RTX 3070',
      query: 'rtx 3070',
      terms: '',
      excluded: '',
      condition: 'Any',
      sources: ['OLX'],
      intervalHours: 24,
      minPrice: null,
      maxPrice: null,
      shippingOnly: false,
      typoVariants: false,
    });
    assert.deepEqual(ctx.service.marketWatchOptions(), [{ id: 'mw-1', name: 'RTX 3070' }]);
    // Second call hits cache and returns identical data.
    assert.deepEqual(ctx.service.marketWatchOptions(), [{ id: 'mw-1', name: 'RTX 3070' }]);

    // Direct SQL write must invalidate immediately via total_changes().
    ctx.db.prepare("UPDATE market_watches SET name = 'RTX 3070 Ti' WHERE id = 'mw-1'").run();
    assert.deepEqual(ctx.service.marketWatchOptions(), [{ id: 'mw-1', name: 'RTX 3070 Ti' }]);

    // Dashboard stats single-pass SQL matches listingsPage counts and updates on writes.
    ctx.db.prepare(`INSERT INTO watches (id, name, query, included_terms, excluded_terms, location, condition, sources_json, exact_urls_json, interval_minutes, sensitivity, shipping_only, ai_relevance, enabled, next_scan_at, created_at, updated_at)
      VALUES ('w1', 'GPU', 'rtx', '', '', 'Polska', 'Any', '["OLX"]', '[]', 5, 1, 0, 1, 1, ?, ?, ?)`).run(now, now, now);
    const l1 = Number(ctx.db.prepare(`INSERT INTO listings (marketplace, listing_id, title, subtitle, price_pln, typical_pln, url, first_seen_at, last_seen_at, posted_at)
      VALUES ('OLX', 'a1', 'RTX 3070', '', 900, 1500, 'https://olx.pl/a1', ?, ?, ?)`).run(now, now, now).lastInsertRowid);
    ctx.db.prepare(`INSERT INTO watch_listings (watch_id, listing_id, typical_pln, typical_source, deal_strength, deal_label, first_seen_at, last_seen_at)
      VALUES ('w1', ?, 1500, 'own-history', 4, 'Very strong', ?, ?)`).run(l1, now, now);
    const dash = ctx.service.dashboard({ listings: 'none' });
    assert.equal(dash.stats.strongDeals, 1);
    assert.equal(dash.stats.newToday, 1);
    assert.equal(dash.stats.aiFiltered, 0);

    // Mark as AI irrelevant via raw SQL -> cached dashboard invalidates immediately.
    ctx.db.prepare(`INSERT INTO listing_relevance (watch_id, marketplace, listing_id, input_hash, model, relevant, relevance_status, reason, checked_at)
      VALUES ('w1', 'OLX', 'a1', 'h', 'm', 0, 'irrelevant', 'box', ?)`).run(now);
    const dash2 = ctx.service.dashboard({ listings: 'none' });
    assert.equal(dash2.stats.strongDeals, 0);
    assert.equal(dash2.stats.newToday, 0);
    assert.equal(dash2.stats.aiFiltered, 1);
  } finally {
    ctx.close();
  }
});

test('pcparts pruneHistory deletes dead classifications and old jev_calls while keeping current rows and recent spend', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scout-pcparts-perf-'));
  try {
    const db = openDb(join(dir, 'pcparts.sqlite'));
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const oldDay = new Date(Date.now() - 45 * 86_400_000).toISOString().slice(0, 10);
    const localOldDay = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);

    db.$client.prepare(`INSERT INTO listings (id, url, title, description, subcat, category_id, status, price_value, price_type, first_seen_at, last_seen_at, content_hash, change_hash, raw)
      VALUES (1001, 'https://www.olx.pl/d/oferta/rtx-3070-CID99-IDabc123.html', 'RTX 3070 8GB', '', 'gpu', 1, 'active', 1400, 'price', ?, ?, 'h1', 'c1', '{}')`).run(now, now);
    const insCls = db.$client.prepare(`INSERT INTO classifications (listing_id, model, catalog_version, content_hash, product_key, product_conf, condition, condition_conf, not_sale_prob, bundle_prob, quantity, is_current, created_at, answers)
      VALUES (1001, 'local:onnx', 'v1', 'h1', 'gpu:rtx-3070-8gb', 0.95, 'used_working', 0.95, 0.01, 0.01, 1, ?, ?, '{}')`);
    insCls.run(0, now);
    insCls.run(0, now);
    insCls.run(1, now);

    const insCall = db.$client.prepare(`INSERT INTO jev_calls (at, day, listing_id, pass, ok, cost) VALUES (?, ?, 1001, ?, ?, ?)`);
    insCall.run(now, oldDay, 'text', 1, 0.001); // older than 30d -> pruned
    insCall.run(now, localOldDay, 'local', 1, 0); // zero-cost older than 7d -> pruned
    insCall.run(now, localOldDay, 'text', 1, 0.001); // paid within 30d -> kept
    insCall.run(now, today, 'local', 1, 0); // today -> kept

    const dry = pruneHistory(db, { apply: false });
    assert.equal(dry.deadClassifications, 2);
    assert.equal(dry.oldJevCalls, 2);

    const applied = pruneHistory(db, { apply: true });
    assert.equal(applied.deadClassifications, 2);
    assert.equal(applied.oldJevCalls, 2);
    assert.equal(applied.complete, true);

    assert.equal(db.$client.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM classifications').get()?.n, 1);
    assert.equal(db.$client.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM jev_calls').get()?.n, 2);

    // Verify URL-token expression index is used and LocalPcpartsSource exposes cacheKey().
    const plan = db.$client
      .query<{ detail: string }, []>(
        "EXPLAIN QUERY PLAN SELECT id FROM listings WHERE instr(url, '-ID') > 0 AND substr(url, instr(url, '-ID') + 3) = 'abc123.html'",
      )
      .all()
      .map((r) => r.detail)
      .join(' | ');
    assert.match(plan, /listings_url_token/);

    bumpEpoch(db.$client);
    const source = new LocalPcpartsSource({ db });
    assert.ok(source.cacheKey().length > 0);

    shrinkMemory(db);
    incrementalVacuum(db, 100);
    await unloadLocalClassifier();
    db.$client.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

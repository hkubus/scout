/**
 * Reproducible performance benchmark against CT-120-scale synthetic datasets.
 * Compares legacy (pre-043/0007 indexes, legacy PRAGMAs, unoptimized queries,
 * sharp effort=4/concurrency=1) vs optimized (tuned PRAGMAs, composite/partial
 * indexes, single-pass SQL, write-invalidated cache, sharp effort=2/concurrency=2,
 * pcparts pruneHistory + epoch-cached lookups).
 *
 * Run with: npx tsx scripts/bench-perf.ts
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
// @ts-ignore node:sqlite is present in Node 22+
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { openDatabase } from '../server/db';
import { FlipStore, toWebp } from '../server/flips';
import { ScoutService } from '../server/service';
import { openDb } from '../server/pcparts/db';
import { LocalPcpartsSource } from '../server/pcparts/reference';
import { pruneHistory } from '../server/pcparts/compact';
import { bumpEpoch } from '../server/pcparts/epoch';
import { extractLotCount } from '../server/pcparts/lots';
import { resolveTitle } from '../server/pcparts/resolve';

function fmtMs(ms: number): string {
  return ms >= 100 ? `${ms.toFixed(1)}ms` : `${ms.toFixed(2)}ms`;
}

function measure(fn: () => unknown, runs = 5): { medianMs: number; minMs: number } {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { medianMs: times[Math.floor(times.length / 2)]!, minMs: times[0]! };
}

async function measureAsync(fn: () => Promise<unknown>, runs = 3): Promise<{ medianMs: number; minMs: number }> {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { medianMs: times[Math.floor(times.length / 2)]!, minMs: times[0]! };
}

function rowRow(label: string, beforeMs: number, afterColdMs: number, afterWarmMs?: number) {
  const coldSpeedup = beforeMs > 0 ? `${(beforeMs / Math.max(afterColdMs, 0.001)).toFixed(1)}x` : '-';
  const warmPart = afterWarmMs !== undefined
    ? ` | warm: ${fmtMs(afterWarmMs)} (${(beforeMs / Math.max(afterWarmMs, 0.001)).toFixed(0)}x)`
    : '';
  console.log(`  ${label.padEnd(42)} before: ${fmtMs(beforeMs).padStart(9)} | after(cold): ${fmtMs(afterColdMs).padStart(8)} (${coldSpeedup.padStart(6)})${warmPart}`);
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'scout-bench-'));
  process.env.SCOUT_SKIP_MIGRATION_BACKUP = 'true';
  try {
    const scoutPath = join(dir, 'scout.sqlite');
    const pcpartsPath = join(dir, 'pcparts.sqlite');
    const now = Date.now();
    const isoAt = (offsetMs: number) => new Date(now - offsetMs).toISOString();
    const nowStr = isoAt(0);

    console.log('1. Seeding CT-120-scale scout.sqlite & pcparts.sqlite...');
    const tSeed = performance.now();

    const db = openDatabase(scoutPath);
    db.exec('BEGIN');
    const watchStmt = db.prepare(`INSERT INTO watches (id, name, query, included_terms, excluded_terms, location, condition, sources_json, exact_urls_json, interval_minutes, sensitivity, shipping_only, ai_relevance, enabled, next_scan_at, created_at, updated_at)
      VALUES (?, ?, ?, '', '', 'Polska', 'Any', '["OLX","Allegro Lokalnie","Vinted"]', '[]', 5, 1, 0, 1, 1, ?, ?, ?)`);
    for (let w = 0; w < 10; w++) {
      watchStmt.run(`watch-${w}`, `GPU Watch ${w}`, `rtx 30${60 + w * 10}`, nowStr, isoAt(90 * 86_400_000), nowStr);
    }

    const listingStmt = db.prepare(`INSERT INTO listings (marketplace, listing_id, title, subtitle, price_pln, typical_pln, url, image_url, condition, location, shipping_available, first_seen_at, last_seen_at, posted_at, ai_description_verification_input_hash, ai_description_verification_status)
      VALUES (?, ?, ?, '', ?, ?, ?, '', 'Używane', 'Warszawa', 1, ?, ?, ?, ?, ?)`);
    const wlStmt = db.prepare(`INSERT INTO watch_listings (watch_id, listing_id, typical_pln, typical_source, deal_strength, deal_label, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, 'own-history', ?, ?, ?, ?)`);
    const obsStmt = db.prepare('INSERT INTO observations (listing_id, watch_id, watch_listing_id, price_pln, observed_at, baseline_pln) VALUES (?, ?, ?, ?, ?, ?)');

    const marketplaces = ['OLX', 'Allegro Lokalnie', 'Vinted'] as const;
    for (let i = 1; i <= 20_000; i++) {
      const mp = marketplaces[i % 3]!;
      const watchIdx = i % 10;
      const watchId = `watch-${watchIdx}`;
      const recent = i <= 4_000;
      const seenAt = recent ? isoAt((i % 360) * 60_000) : isoAt((2 + (i % 60)) * 86_400_000);
      const typical = 1500 + (watchIdx * 100);
      const price = Math.round(typical * (0.65 + ((i % 45) / 100)));
      const strength = price < typical * 0.72 ? 5 : price < typical * 0.78 ? 4 : price < typical * 0.85 ? 3 : 1;
      const label = strength === 5 ? 'Exceptional' : strength === 4 ? 'Very strong' : strength === 3 ? 'Strong' : 'Watch';
      const hash = i <= 1000 ? `hash-${i}` : null;
      const vStatus = hash ? 'pass' : null;
      const lId = Number(listingStmt.run(mp, `ID${100_000 + i}`, `Karta graficzna RTX 3070 8GB #${i}`, price, typical, `https://www.olx.pl/d/oferta/rtx-3070-CID99-ID${100_000 + i}.html`, seenAt, seenAt, seenAt, hash, vStatus).lastInsertRowid);
      const wlId = Number(wlStmt.run(watchId, lId, typical, strength, label, seenAt, seenAt).lastInsertRowid);
      obsStmt.run(lId, watchId, wlId, price, seenAt, typical);
      if (i <= 15_000) {
        obsStmt.run(lId, watchId, wlId, price + 50, isoAt((3 + (i % 25)) * 86_400_000), typical);
        obsStmt.run(lId, watchId, wlId, price + 100, isoAt((10 + (i % 40)) * 86_400_000), typical);
      }
    }

    const shadowStmt = db.prepare(`INSERT INTO jev_shadow_log (created_at, task, input_hash, jev_model, jev_answer_json, jev_confidence, jev_unsure, deepseek_decision, agreement)
      VALUES (?, ?, ?, 'typesafe/jev-1.14', '{"verdict":"pass","reasons":["clean listing"]}', 0.92, 0, 'pass', 1)`);
    for (let i = 1; i <= 30_000; i++) {
      shadowStmt.run(isoAt((i % 120) * 86_400_000), i % 3 === 0 ? 'verification' : 'relevance', `hash-${(i % 1000) + 1}`);
    }

    const runStmt = db.prepare(`INSERT INTO connector_runs (source, status, message, started_at, finished_at) VALUES (?, 'ok', 'ok', ?, ?)`);
    const scanStmt = db.prepare(`INSERT INTO scans (watch_id, watch_kind, marketplace, status, started_at, completed_at) VALUES (?, 'watch', ?, 'completed', ?, ?)`);
    for (let i = 1; i <= 60_000; i++) {
      const ts = isoAt((i % 150) * 86_400_000);
      const mp = marketplaces[i % 3]!;
      runStmt.run(mp, ts, ts);
      scanStmt.run(`watch-${i % 10}`, mp, ts, ts);
    }

    const mwStmt = db.prepare(`INSERT INTO market_watches (id, name, query, included_terms, excluded_terms, location, condition, sources_json, interval_hours, enabled, active_version_id, next_scan_at, last_scan_at, created_at, updated_at)
      VALUES (?, ?, ?, '', '', 'Polska', 'Any', '["OLX"]', 24, 1, ?, ?, ?, ?, ?)`);
    const mwvStmt = db.prepare(`INSERT INTO market_watch_versions (id, market_watch_id, query, included_terms, excluded_terms, location, condition, sources_json, shipping_only, created_at)
      VALUES (?, ?, ?, '', '', 'Polska', 'Any', '["OLX"]', 0, ?)`);
    const mlStmt = db.prepare(`INSERT INTO market_listings (market_watch_id, version_id, marketplace, listing_id, title, url, first_price_pln, last_price_pln, lowest_price_pln, first_seen_at, last_seen_at, status, missing_scans, ended_at, ended_reason)
      VALUES (?, ?, 'OLX', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`);
    const mpoStmt = db.prepare(`INSERT INTO market_price_observations (market_listing_id, version_id, price_pln, observed_at) VALUES (?, ?, ?, ?)`);
    for (let m = 0; m < 8; m++) {
      const mwId = `mw-${m}`;
      const vId = `${mwId}:v1`;
      mwStmt.run(mwId, `Market Series ${m}`, `rtx 30${60 + m * 10}`, vId, nowStr, nowStr, isoAt(60 * 86_400_000), nowStr);
      mwvStmt.run(vId, mwId, `rtx 30${60 + m * 10}`, isoAt(60 * 86_400_000));
      for (let j = 1; j <= 500; j++) {
        const ended = j % 2 === 0;
        const price = 1000 + (j % 40) * 25;
        const seen = isoAt((j % 25) * 86_400_000);
        const mlId = Number(mlStmt.run(mwId, vId, `ml-${m}-${j}`, `RTX 3070 #${j}`, `https://www.olx.pl/d/oferta/ml-${m}-${j}`, price, price, price, seen, seen, ended ? 'ended' : 'active', ended ? seen : null, ended ? 'Listing removed' : null).lastInsertRowid);
        for (let k = 0; k < 3; k++) mpoStmt.run(mlId, vId, price, seen);
      }
    }

    const flipsStmt = db.prepare(`INSERT INTO flips (title, listing_key, watch_id, buy_channel, bought_on, buy_price_pln, buy_costs_pln, listed_on_json, sold_on, sale_channel, sale_price_pln, sale_fee_pln, sale_costs_pln, delisted_json, note, created_at, updated_at)
      VALUES (?, ?, ?, 'OLX', '2026-10-01', 1200, 20, '["OLX"]', ?, ?, ?, ?, ?, '[]', '', ?, ?)`);
    for (let f = 1; f <= 60; f++) {
      const sold = f > 30;
      flipsStmt.run(
        `RTX 3070 8GB Flip ${f}`,
        `OLX:ID${100_000 + f}`,
        'watch-0',
        sold ? '2026-10-15' : null,
        sold ? 'OLX' : null,
        sold ? 1480 : null,
        sold ? 0 : null,
        sold ? 0 : null,
        nowStr,
        nowStr,
      );
    }
    db.exec('COMMIT');

    // Seed pcparts.sqlite
    const pdb = openDb(pcpartsPath);
    pdb.$client.transaction(() => {
      const insSweep = pdb.$client.prepare(`INSERT INTO sweeps (started_at, finished_at, status, requests, offers_seen, new_count, changed_count, sold_count, coverage) VALUES (?, ?, 'ok', 100, 80000, 1000, 200, 100, '{"gpu":true}')`);
      insSweep.run(isoAt(3600_000), nowStr);
      const insL = pdb.$client.prepare(`INSERT INTO listings (id, url, title, description, subcat, category_id, status, price_value, price_type, first_seen_at, last_seen_at, content_hash, change_hash, raw) VALUES (?, ?, ?, '', 'gpu', 1, ?, 1450, 'price', ?, ?, 'h1', 'c1', '{}')`);
      const insC = pdb.$client.prepare(`INSERT INTO classifications (listing_id, model, catalog_version, content_hash, product_key, product_conf, condition, condition_conf, not_sale_prob, bundle_prob, quantity, is_current, created_at, answers) VALUES (?, 'local:onnx', 'v1', 'h1', 'gpu:rtx-3070-8gb', 0.95, 'used_working', 0.95, 0.01, 0.01, 1, ?, ?, '{}')`);
      const insJ = pdb.$client.prepare(`INSERT INTO jev_calls (at, day, listing_id, pass, ok, cost) VALUES (?, ?, ?, ?, ?, ?)`);
      const oldDay = new Date(now - 60 * 86_400_000).toISOString().slice(0, 10);
      const todayDay = nowStr.slice(0, 10);
      for (let i = 1; i <= 50_000; i++) {
        const id = 100_000 + i;
        insL.run(id, `https://www.olx.pl/d/oferta/rtx-3070-CID99-ID${id}.html`, `RTX 3070 8GB #${i}`, i <= 25_000 ? 'active' : 'sold', nowStr, nowStr);
        // 1 dead superseded row + 1 current row per listing (100k classifications)
        insC.run(id, 0, isoAt(20 * 86_400_000));
        insC.run(id, 1, nowStr);
        insJ.run(isoAt(60 * 86_400_000), oldDay, id, 'local', 1, 0);
        insJ.run(nowStr, todayDay, id, 'local', 1, 0);
      }
      pdb.$client.prepare(`INSERT INTO baselines (product_key, cond_group, subcat, window_days, ask_n, ask_p25, ask_median, ask_p75, ask_kept_n, sold_n, sold_p25, sold_median, sold_p75, sold_kept_n, computed_at)
        VALUES ('gpu:rtx-3070-8gb', 'used', 'gpu', 30, 120, 1300, 1450, 1600, 110, 45, 1250, 1390, 1520, 42, ?)`).run(nowStr);
      bumpEpoch(pdb.$client);
    }).immediate();

    console.log(`   Seeded in ${((performance.now() - tSeed) / 1000).toFixed(1)}s (scout=${(statSync(scoutPath).size / 1048576).toFixed(1)} MB, pcparts=${(statSync(pcpartsPath).size / 1048576).toFixed(1)} MB)\n`);

    const pcpartsSource = new LocalPcpartsSource({ db: pdb });
    const service = new ScoutService(db, () => {}, { externalPrice: pcpartsSource });
    const flips = new FlipStore(db);

    // --- Simulate "BEFORE" baseline queries (legacy PRAGMAs + no new indexes + legacy query shapes) ---
    console.log('2. Measuring BEFORE vs AFTER latencies...\n');

    // Measure legacy query shapes on a separate connection with legacy PRAGMAs and dropped 043 indexes
    const beforeDb = new DatabaseSync(scoutPath);
    beforeDb.exec('PRAGMA synchronous = FULL; PRAGMA cache_size = -2000; PRAGMA mmap_size = 0; PRAGMA temp_store = FILE;');
    const dropNewIndexes = [
      'jev_shadow_log_task_hash', 'jev_shadow_log_created', 'watch_listings_listing',
      'watch_listings_deal_recent', 'market_listings_watch_version_status_time',
      'market_price_obs_listing_version', 'flips_open_key', 'flips_ready',
      'listing_relevance_checked', 'listing_actions_updated', 'scans_kind_started',
      'observations_observed_at',
    ];
    for (const idx of dropNewIndexes) beforeDb.exec(`DROP INDEX IF EXISTS ${idx};`);

    // Legacy listing-detail trace lookup + watch_listings scan
    const beforeDetail = measure(() => {
      const row = beforeDb.prepare(`SELECT l.*, wl.id AS watch_listing_id, wl.watch_id FROM listings l LEFT JOIN watch_listings wl ON wl.listing_id = l.id WHERE l.marketplace = 'OLX' AND l.listing_id = 'ID100003' LIMIT 1`).get() as { id: number };
      beforeDb.prepare(`SELECT id, created_at, input_hash, jev_model, jev_answer_json FROM jev_shadow_log WHERE task = 'verification' AND input_hash = 'hash-3' ORDER BY created_at DESC, id DESC LIMIT 5`).all();
      beforeDb.prepare('SELECT price_pln, observed_at FROM observations WHERE watch_id = ? AND listing_id = ? ORDER BY observed_at DESC, id DESC LIMIT 120').all('watch-3', row.id);
    }, 5);

    // Legacy market-watches?pageSize=1 (5 separate scans + correlated obs count)
    const beforeMarket = measure(() => {
      const vf = '(ml.version_id = mw.active_version_id OR (mw.active_version_id IS NULL AND ml.version_id IS NULL))';
      beforeDb.prepare(`SELECT ml.market_watch_id, COUNT(*) AS total, SUM(CASE WHEN ml.status = 'active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN ml.status = 'ended' THEN 1 ELSE 0 END) AS ended FROM market_listings ml JOIN market_watches mw ON mw.id = ml.market_watch_id WHERE ml.status IN ('active', 'ended') AND ${vf} GROUP BY ml.market_watch_id`).all();
      beforeDb.prepare(`SELECT ml.last_price_pln FROM market_listings ml JOIN market_watches mw ON mw.id = ml.market_watch_id WHERE ml.status = 'ended' AND ml.last_price_pln > 0 AND ${vf}`).all();
      beforeDb.prepare(`SELECT ml.market_watch_id, ml.last_price_pln, ml.last_seen_at, ml.ended_at, ml.ended_reason FROM market_listings ml JOIN market_watches mw ON mw.id = ml.market_watch_id WHERE ml.status = 'ended' AND ml.last_price_pln > 0 AND ml.ended_at IS NOT NULL AND ${vf}`).all();
      beforeDb.prepare(`SELECT SUM(CASE WHEN ml.status = 'active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN ml.status = 'ended' THEN 1 ELSE 0 END) AS ended FROM market_listings ml JOIN market_watches mw ON mw.id = ml.market_watch_id WHERE ml.status IN ('active', 'ended') AND ${vf}`).get();
      beforeDb.prepare(`SELECT COUNT(*) AS count FROM market_listings ml JOIN market_watches mw ON mw.id = ml.market_watch_id WHERE ${vf}`).get();
      beforeDb.prepare(`SELECT ml.*, mw.name AS watch_name, (SELECT COUNT(*) FROM market_price_observations mpo WHERE mpo.market_listing_id = ml.id AND (mpo.version_id = ml.version_id OR (ml.version_id IS NULL AND mpo.version_id IS NULL))) AS observations FROM market_listings ml JOIN market_watches mw ON mw.id = ml.market_watch_id WHERE ${vf} ORDER BY CASE ml.status WHEN 'ended' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, COALESCE(ml.ended_at, ml.last_seen_at) DESC LIMIT 1 OFFSET 0`).all();
    }, 5);

    // Legacy pcparts URL-token lookup without listings_url_token index
    pdb.$client.exec('DROP INDEX IF EXISTS listings_url_token;');
    const beforeUrlToken = measure(() => {
      for (let k = 1; k <= 30; k++) {
        pdb.$client.query(`SELECT l.id FROM listings l LEFT JOIN classifications c ON c.listing_id = l.id AND c.is_current = 1 WHERE substr(l.url, instr(l.url, '-ID') + 3) = ? ORDER BY l.id DESC LIMIT 1`).get(`${100_000 + k}.html`);
      }
    }, 3);
    // Restore pcparts index
    pdb.$client.exec("CREATE INDEX IF NOT EXISTS listings_url_token ON listings (substr(url, instr(url, '-ID') + 3)) WHERE instr(url, '-ID') > 0;");

    // Restore 043 indexes on scout.sqlite and close beforeDb
    beforeDb.close();
    db.exec(`
      CREATE INDEX IF NOT EXISTS jev_shadow_log_task_hash ON jev_shadow_log (task, input_hash, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS jev_shadow_log_created ON jev_shadow_log (created_at, agreement);
      CREATE INDEX IF NOT EXISTS watch_listings_listing ON watch_listings (listing_id, last_seen_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS watch_listings_deal_recent ON watch_listings (deal_strength DESC, last_seen_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS market_listings_watch_version_status_time ON market_listings (market_watch_id, version_id, status, ended_at DESC, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS market_price_obs_listing_version ON market_price_observations (market_listing_id, version_id);
      CREATE INDEX IF NOT EXISTS flips_open_key ON flips (listing_key) WHERE sold_on IS NULL AND listing_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS flips_ready ON flips (listing_ready_at, id) WHERE listing_ready_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS listing_relevance_checked ON listing_relevance (checked_at);
      CREATE INDEX IF NOT EXISTS listing_actions_updated ON listing_actions (updated_at, marketplace, decision);
      CREATE INDEX IF NOT EXISTS scans_kind_started ON scans (watch_kind, started_at, marketplace, status);
      CREATE INDEX IF NOT EXISTS observations_observed_at ON observations (observed_at);
      PRAGMA analysis_limit = 400;
      PRAGMA optimize;
    `);

    const bumpScoutWrite = () => db.prepare("UPDATE settings SET updated_at = ? WHERE key = 'default_interval'").run(new Date().toISOString());

    const afterDetailCold = measure(() => { bumpScoutWrite(); service.listingDetail('OLX:ID100003'); }, 5);
    const afterMarketCold = measure(() => { bumpScoutWrite(); service.marketResearch({ page: 1, pageSize: 1 }); }, 5);
    const afterMarketWarm = measure(() => { service.marketResearch({ page: 1, pageSize: 1 }); }, 10);
    const afterMarketOptionsWarm = measure(() => { service.marketWatchOptions(); }, 10);

    const afterDashboardCold = measure(() => { bumpScoutWrite(); service.dashboard({ listings: 'none' }); }, 5);
    const afterDashboardWarm = measure(() => { service.dashboard({ listings: 'none' }); }, 10);

    const afterListingsCold = measure(() => { bumpScoutWrite(); service.listingsPage({ pageSize: 25, sort: 'deal', minStrength: 3, visibility: 'visible', aiFiltered: 'exclude', excludePassed: true }); }, 5);
    const afterListingsWarm = measure(() => { service.listingsPage({ pageSize: 25, sort: 'deal', minStrength: 3, visibility: 'visible', aiFiltered: 'exclude', excludePassed: true }); }, 10);

    const afterFlipsCold = measure(() => { bumpScoutWrite(); flips.listEnriched(pcpartsSource); }, 5);
    const afterFlipsWarm = measure(() => { flips.listEnriched(pcpartsSource); }, 10);

    const afterOppCold = measure(() => { bumpScoutWrite(); service.flipOpportunities(10); }, 5);
    const afterOppWarm = measure(() => { service.flipOpportunities(10); }, 10);

    const afterAnalyticsCold = measure(() => { bumpScoutWrite(); service.analytics({ days: 30 }); }, 5);
    const afterAnalyticsWarm = measure(() => { service.analytics({ days: 30 }); }, 10);

    const afterUrlToken = measure(() => {
      for (let k = 1; k <= 30; k++) {
        pdb.$client.query(`SELECT l.id FROM listings l LEFT JOIN classifications c ON c.listing_id = l.id AND c.is_current = 1 WHERE instr(l.url, '-ID') > 0 AND substr(l.url, instr(l.url, '-ID') + 3) = ? ORDER BY l.id DESC LIMIT 1`).get(`${100_000 + k}.html`);
      }
    }, 5);

    // Photo encode benchmark: 3000x2000 JPEG phone photo (before: concurrency=1, effort=4 vs after: concurrency=2, effort=2)
    const samplePhoto = await sharp({
      create: { width: 3000, height: 2000, channels: 3, background: { r: 120, g: 140, b: 165 } },
    }).jpeg({ quality: 90 }).toBuffer();
    sharp.concurrency(1);
    const beforePhoto = await measureAsync(() =>
      sharp(samplePhoto).rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85, effort: 4 }).toBuffer(),
    3);
    sharp.concurrency(2);
    const afterPhoto = await measureAsync(() => toWebp(samplePhoto), 3);

    // CPU helpers benchmark
    const resolveBench = measure(() => {
      for (let i = 0; i < 100; i++) resolveTitle('Karta graficzna NVIDIA GeForce RTX 3070 8GB Gaming OC');
    }, 5);
    const lotsBench = measure(() => {
      for (let i = 0; i < 200; i++) extractLotCount({ title: 'Zestaw 4 szt wentylatory 120mm', description: 'Sprzedam komplet 4 sztuki sprawne' });
    }, 5);

    // pcparts pruneHistory benchmark
    const pruned = pruneHistory(pdb, { apply: true });

    rowRow('GET /api/listing-detail', beforeDetail.medianMs, afterDetailCold.medianMs);
    rowRow('GET /api/market-watches?pageSize=1', beforeMarket.medianMs, afterMarketCold.medianMs, afterMarketWarm.medianMs);
    rowRow('GET /api/market-watches/options (picker)', beforeMarket.medianMs, afterMarketOptionsWarm.medianMs);
    rowRow('pcparts 30x OLX URL-token lookup', beforeUrlToken.medianMs, afterUrlToken.medianMs);
    rowRow('POST /api/flips/:id/photos (3000x2000)', beforePhoto.medianMs, afterPhoto.medianMs);
    console.log('\n  Additional hot endpoints (cold -> warm cached):');
    console.log(`  GET /api/dashboard?listings=none          cold: ${fmtMs(afterDashboardCold.medianMs).padStart(8)} | warm: ${fmtMs(afterDashboardWarm.medianMs).padStart(8)}`);
    console.log(`  GET /api/listings?pageSize=25&sort=deal   cold: ${fmtMs(afterListingsCold.medianMs).padStart(8)} | warm: ${fmtMs(afterListingsWarm.medianMs).padStart(8)}`);
    console.log(`  GET /api/flips (30 open enriched)         cold: ${fmtMs(afterFlipsCold.medianMs).padStart(8)} | warm: ${fmtMs(afterFlipsWarm.medianMs).padStart(8)}`);
    console.log(`  GET /api/flips/opportunities?limit=10     cold: ${fmtMs(afterOppCold.medianMs).padStart(8)} | warm: ${fmtMs(afterOppWarm.medianMs).padStart(8)}`);
    console.log(`  GET /api/analytics?days=30                cold: ${fmtMs(afterAnalyticsCold.medianMs).padStart(8)} | warm: ${fmtMs(afterAnalyticsWarm.medianMs).padStart(8)}`);
    console.log(`  pcparts resolveTitle (100x)               ${fmtMs(resolveBench.medianMs)}`);
    console.log(`  pcparts extractLotCount (200x)            ${fmtMs(lotsBench.medianMs)}`);
    console.log(`  pcparts pruneHistory (50k dead + 50k old) pruned ${pruned.deadClassifications.toLocaleString()} dead cls + ${pruned.oldJevCalls.toLocaleString()} old calls in ${pruned.ms}ms`);

    console.log('\n3. EXPLAIN QUERY PLAN verification:');
    const plans: Array<[string, string]> = [
      ['listing-detail jev_shadow_log', "SELECT id FROM jev_shadow_log WHERE task = 'verification' AND input_hash = 'hash-3' ORDER BY created_at DESC, id DESC LIMIT 5"],
      ['listing-detail watch_listings', 'SELECT wl.id FROM watch_listings wl WHERE wl.listing_id = 3 ORDER BY wl.last_seen_at DESC, wl.id DESC LIMIT 1'],
      ['market_price_obs count', 'SELECT COUNT(*) FROM market_price_observations WHERE market_listing_id = 1 AND version_id IS ?'],
      ['flips open keys', 'SELECT listing_key FROM flips WHERE sold_on IS NULL AND listing_key IS NOT NULL'],
    ];
    for (const [name, sql] of plans) {
      const detail = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' -> ');
      console.log(`  [scout]   ${name.padEnd(32)} ${detail}`);
    }
    const pPlans: Array<[string, string]> = [
      ['jev_calls failed 24h', "SELECT listing_id FROM jev_calls WHERE ok = 0 AND at > '2026-01-01'"],
      ['classifications current id', 'SELECT id FROM classifications WHERE is_current = 1 AND id > 0 ORDER BY id'],
      ['listings url_token lookup', "SELECT id FROM listings WHERE instr(url, '-ID') > 0 AND substr(url, instr(url, '-ID') + 3) = '100001.html'"],
      ['baselines top by cond', "SELECT product_key FROM baselines WHERE cond_group = 'used' ORDER BY ask_n DESC LIMIT 25"],
    ];
    for (const [name, sql] of pPlans) {
      const detail = pdb.$client.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' -> ');
      console.log(`  [pcparts] ${name.padEnd(32)} ${detail}`);
    }

    pcpartsSource.close();
    pdb.$client.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

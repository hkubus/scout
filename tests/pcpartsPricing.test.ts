import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db';
import { FlipStore, enrichFlipsWithMarketReference } from '../server/flips';
import { bumpEpoch, openDb, schema, type DB } from '../server/pcparts';
import { LocalPcpartsSource } from '../server/pcparts/reference';
import { ResaleContext } from '../server/resale';
import { ScoutService } from '../server/service';
import {
  comparePriceToMarket,
  marketCaveats,
  projectFlipFromMarket,
  suggestedResaleFromMarket,
  toPcpartsResaleEvidence,
} from '../src/pcpartsPricing';
import { DEFAULT_FEE_PRESETS, estimateResaleNet, resaleBasis } from '../src/profit';
import type { ExternalPriceFigure } from '../src/types';

if (process.env.SCOUT_JEV_MODE === undefined) process.env.SCOUT_JEV_MODE = 'legacy';

const FIXED_NOW = () => Date.parse('2026-11-29T22:00:00.000Z');
const AS_OF = '2026-11-29T20:00:00.000Z';

function seedPcpartsDb(db: DB) {
  db.insert(schema.sweeps)
    .values({
      startedAt: '2026-11-29T19:00:00.000Z',
      finishedAt: AS_OF,
      status: 'ok',
      offersSeen: 100,
      coverage: JSON.stringify(['gpu:0-10000']),
    })
    .run();
  db.insert(schema.baselines)
    .values([
      {
        productKey: 'gpu:rtx-3060-12gb',
        condGroup: 'used',
        subcat: 'gpu',
        windowDays: 30,
        askN: 40,
        askKeptN: 38,
        askP25: 950,
        askMedian: 1050,
        askP75: 1150,
        soldN: 0,
        soldKeptN: 0,
        computedAt: AS_OF,
      },
      {
        productKey: 'gpu:rtx-3070',
        condGroup: 'used',
        subcat: 'gpu',
        windowDays: 30,
        askN: 20,
        askKeptN: 18,
        askP25: 1200,
        askMedian: 1350,
        askP75: 1500,
        soldN: 12,
        soldKeptN: 11,
        soldP25: 1150,
        soldMedian: 1280,
        soldP75: 1400,
        computedAt: AS_OF,
      },
    ])
    .run();
  bumpEpoch(db.$client, { stats: true, at: AS_OF });
}

function makeFigure(overrides: Partial<ExternalPriceFigure> = {}): ExternalPriceFigure {
  return {
    kind: 'research',
    id: 'gpu:rtx-3060-12gb|used',
    name: 'RTX 3060 12GB',
    variant: null,
    typicalPrice: 1050,
    p25: 950,
    p75: 1150,
    samples: 38,
    ready: true,
    basis: 'asking prices of active listings',
    updatedAt: AS_OF,
    source: 'olxdemon',
    marketplace: 'OLX',
    currency: 'PLN',
    lookup: 'title',
    productKey: 'gpu:rtx-3060-12gb',
    conditionGroup: 'used',
    typicalSource: 'research-asking',
    asOf: AS_OF,
    stale: false,
    probableSales: 'learning',
    dataVersion: '1.1.abc',
    flags: ['probable_sales_learning'],
    comparison: null,
    url: '/pcparts?product=gpu%3Artx-3060-12gb',
    ...overrides,
  };
}

test('resaleBasis incorporates pcparts fallback with proper priority and never leaks without evidence', () => {
  const askingPcparts = toPcpartsResaleEvidence(makeFigure());
  const probablePcparts = toPcpartsResaleEvidence(
    makeFigure({
      id: 'gpu:rtx-3070|used',
      name: 'RTX 3070',
      productKey: 'gpu:rtx-3070',
      typicalPrice: 1280,
      p25: 1150,
      p75: 1400,
      samples: 11,
      typicalSource: 'probable-sale-band',
    }),
  );

  // Without typical and without pcparts: null (existing contract).
  assert.equal(resaleBasis(null), null);

  // Without typical (learning watch): pcparts asking band falls back to 88% of OLX PC-parts median.
  assert.deepEqual(resaleBasis(null, { pcparts: askingPcparts }), {
    source: 'pcparts-market',
    resalePrice: 924,
    samples: 38,
    label: '88% of OLX PC-parts median',
  });

  // Without typical: pcparts probable-sale band uses p25 directly.
  assert.deepEqual(resaleBasis(null, { pcparts: probablePcparts }), {
    source: 'pcparts-market',
    resalePrice: 1150,
    samples: 11,
    label: 'OLX PC-parts probable-sale p25',
  });

  // With a ready watch typical: own-sales and Scout's own sale-band still win over pcparts.
  assert.equal(
    resaleBasis(1400, { ownSales: [1200], pcparts: probablePcparts })?.source,
    'own-sales',
  );
  assert.equal(
    resaleBasis(1400, { bandP25: 1180, bandSamples: 9, pcparts: probablePcparts })?.source,
    'sale-band',
  );

  // With a ready watch typical and no own/Scout band: pcparts probable-sale band beats flat 88% haircut, capped at typical.
  assert.deepEqual(resaleBasis(1400, { pcparts: probablePcparts }), {
    source: 'pcparts-market',
    resalePrice: 1150,
    samples: 11,
    label: 'OLX PC-parts probable-sale p25',
  });
  assert.equal(resaleBasis(1000, { pcparts: probablePcparts })?.resalePrice, 1000);

  // With a ready watch typical and only asking prices in pcparts: Scout's own typical-haircut stays primary.
  assert.equal(resaleBasis(1100, { pcparts: askingPcparts })?.source, 'typical-haircut');

  // estimateResaleNet works end-to-end when typical is null and pcparts provides the basis.
  const est = estimateResaleNet(750, null, DEFAULT_FEE_PRESETS.OLX, { pcparts: askingPcparts });
  assert.ok(est);
  assert.equal(est.basis.source, 'pcparts-market');
  assert.equal(est.basis.resalePrice, 924);
  assert.equal(est.net, 136); // 924 - (3.99 + 4.6% * 750 = 38.49) - 750 = 135.51 -> 136
});

test('pcpartsPricing helpers compute deltas, suggested resale, caveats, and respect user asking price', () => {
  const asking = makeFigure();
  assert.deepEqual(suggestedResaleFromMarket(asking), {
    resalePrice: 924,
    medianPrice: 1050,
    p25Price: 950,
    p75Price: 1150,
    basisLabel: '88% of OLX PC-parts median',
    typicalSource: 'research-asking',
    samples: 38,
  });

  const probable = makeFigure({ typicalSource: 'probable-sale-band', typicalPrice: 1280, p25: 1150, p75: 1400, samples: 11 });
  assert.equal(suggestedResaleFromMarket(probable)?.resalePrice, 1150);
  assert.equal(suggestedResaleFromMarket(probable)?.basisLabel, 'OLX PC-parts probable-sale p25');
  assert.equal(suggestedResaleFromMarket(null), null);

  const cheap = comparePriceToMarket(900, asking);
  assert.deepEqual(cheap, {
    diffPln: -150,
    diffPercent: -14.3,
    position: 'below_p25',
    tone: 'strong',
    percentText: '−14%',
    positionLabel: 'below p25',
  });
  const slightlyBelow = comparePriceToMarket(1000, asking);
  assert.equal(slightlyBelow?.tone, 'below');
  assert.equal(slightlyBelow?.percentText, '−4.8%');
  assert.equal(comparePriceToMarket(1050, asking)?.percentText, '0%');
  const pricey = comparePriceToMarket(1260, asking);
  assert.equal(pricey?.tone, 'above');
  assert.equal(pricey?.percentText, '+20%');
  assert.equal(comparePriceToMarket(0, asking), null);
  assert.equal(comparePriceToMarket(900, null), null);

  // Flip projection uses OLX PC-parts when user has no asking price, and respects user asking price when entered.
  const fromMarket = projectFlipFromMarket({
    buyPrice: 700,
    buyCosts: 40,
    preset: DEFAULT_FEE_PRESETS.OLX,
    marketReference: asking,
  });
  assert.deepEqual(fromMarket, {
    resalePrice: 924,
    source: 'pcparts-market',
    sourceLabel: '88% of OLX PC-parts median',
    fee: 0,
    net: 184,
    roiPercent: 25,
    marginPercent: 20,
  });

  const fromUser = projectFlipFromMarket({
    buyPrice: 700,
    buyCosts: 40,
    preset: DEFAULT_FEE_PRESETS['Allegro Lokalnie'],
    userAskingPrice: 1100,
    marketReference: asking,
  });
  assert.equal(fromUser?.source, 'user-ask');
  assert.equal(fromUser?.resalePrice, 1100);
  assert.equal(fromUser?.fee, 53.9);
  assert.equal(fromUser?.net, 306);

  assert.equal(projectFlipFromMarket({ buyPrice: 700, buyCosts: 0, preset: DEFAULT_FEE_PRESETS.OLX }), null);
  assert.equal(marketCaveats(['stale', 'unknown_flag']).length, 1);
  assert.equal(marketCaveats(['stale'])[0].warn, true);
});

test('ResaleContext caches pcparts lookups per request and skips when own sales already exist', () => {
  let pcpartsCalls = 0;
  const ctx = new ResaleContext(DEFAULT_FEE_PRESETS, {
    flips: () => [{ title: 'RTX 3070 Gaming', watchId: 'gpu-3070', soldOn: '2026-11-10', salePrice: 1250 }],
    watches: () => [
      { id: 'gpu-3070', query: 'rtx 3070', includedTerms: '', excludedTerms: '', groups: [], referenceId: null },
      { id: 'gpu-3060', query: 'rtx 3060', includedTerms: '', excludedTerms: '', groups: [], referenceId: null },
    ],
    band: () => ({ p25: null, samples: 0 }),
    pcparts: ({ title }) => {
      pcpartsCalls += 1;
      return title?.toLowerCase().includes('3060')
        ? { typicalPrice: 1050, p25: 950, samples: 38, typicalSource: 'research-asking' }
        : null;
    },
  }, Date.parse('2026-11-20T12:00:00Z'));

  // Own sales exist for gpu-3070 -> pcparts should not even be queried.
  const owned = ctx.estimate('OLX', 'gpu-3070', null, 900, 1400, { title: 'RTX 3070 Gaming' });
  assert.equal(owned?.basis.source, 'own-sales');
  assert.equal(pcpartsCalls, 0);

  // Learning watch (typical === null) -> falls back to pcparts and caches identical title.
  const first = ctx.estimate('OLX', 'gpu-3060', null, 750, null, { title: 'Gigabyte RTX 3060 12GB' });
  const second = ctx.estimate('OLX', 'gpu-3060', null, 800, null, { title: 'Gigabyte RTX 3060 12GB' });
  assert.equal(first?.basis.source, 'pcparts-market');
  assert.equal(second?.basis.source, 'pcparts-market');
  assert.equal(pcpartsCalls, 1);

  // Non-matching item gracefully returns null.
  assert.equal(ctx.estimate('OLX', 'gpu-3060', null, 200, null, { title: 'Nintendo Switch OLED' }), null);
});

test('manualSearch attaches marketReference when pcparts matches and omits it when off or unmatched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scout-pcparts-search-'));
  const scoutDb = openDatabase(join(dir, 'scout.sqlite'));
  const pcpartsDb = openDb(':memory:');
  seedPcpartsDb(pcpartsDb);
  const source = new LocalPcpartsSource({ db: pcpartsDb, now: FIXED_NOW });
  const olxApi = JSON.parse(readFileSync(new URL('./fixtures-olx-api.json', import.meta.url), 'utf8'));

  const mockOlx = async () => ({
    status: 200,
    json: {
      data: [
        {
          ...olxApi.search.data[0],
          id: 999001,
          title: 'Gigabyte RTX 3060 12GB Eagle',
          params: [{ key: 'price', value: { value: 900, currency: 'PLN', negotiable: false } }],
        },
      ],
      metadata: { visible_total_count: 1 },
    },
  });

  try {
    const serviceOn = new ScoutService(scoutDb, () => {}, { externalPrice: source, suggestVariantGroups: async () => [] });
    (serviceOn as any).fetchOlxApi = mockOlx;
    const matched = await serviceOn.manualSearch({ query: 'RTX 3060 12GB', sources: ['OLX'], aiRelevance: false });
    assert.equal(matched.marketReference?.productKey, 'gpu:rtx-3060-12gb');
    assert.equal(matched.marketReference?.typicalPrice, 1050);

    // Non-PC-part query omits marketReference cleanly.
    const unmatched = await serviceOn.manualSearch({ query: 'iphone 13', sources: ['OLX'], aiRelevance: false });
    assert.equal('marketReference' in unmatched, false);

    // Without pcparts configured, manualSearch omits marketReference cleanly.
    const serviceOff = new ScoutService(scoutDb, () => {}, { suggestVariantGroups: async () => [] });
    (serviceOff as any).fetchOlxApi = mockOlx;
    const offResult = await serviceOff.manualSearch({ query: 'RTX 3060 12GB', sources: ['OLX'], aiRelevance: false });
    assert.equal('marketReference' in offResult, false);
  } finally {
    pcpartsDb.$client.close();
    scoutDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flips enrichment, agent flips, flip opportunities, and scout_price_reference.best contract with pcparts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scout-pcparts-flips-'));
  const scoutDb = openDatabase(join(dir, 'scout.sqlite'));
  const pcpartsDb = openDb(':memory:');
  seedPcpartsDb(pcpartsDb);
  const source = new LocalPcpartsSource({ db: pcpartsDb, now: FIXED_NOW });

  try {
    const store = new FlipStore(scoutDb);
    const openGpu = store.create({ title: 'MSI RTX 3070 Ventus', buyChannel: 'OLX', boughtOn: '2026-11-20', buyPrice: 950, buyCosts: 40 });
    const openOther = store.create({ title: 'Nintendo Switch OLED', buyChannel: 'Vinted', boughtOn: '2026-11-21', buyPrice: 900 });
    const soldGpu = store.create({ title: 'Gigabyte RTX 3060 12GB', buyChannel: 'OLX', boughtOn: '2026-11-01', buyPrice: 800 });
    store.update(soldGpu.id, { soldOn: '2026-11-10', saleChannel: 'OLX', salePrice: 1050 });

    // enrichFlipsWithMarketReference attaches only to matching unsold flips and no-ops when source is null.
    const raw = store.list();
    assert.deepEqual(enrichFlipsWithMarketReference(raw, null), raw);
    const enriched = enrichFlipsWithMarketReference(raw, source);
    const enrichedOpenGpu = enriched.flips.find((f) => f.id === openGpu.id)!;
    const enrichedOpenOther = enriched.flips.find((f) => f.id === openOther.id)!;
    const enrichedSoldGpu = enriched.flips.find((f) => f.id === soldGpu.id)!;
    assert.equal(enrichedOpenGpu.marketReference?.productKey, 'gpu:rtx-3070');
    assert.equal(enrichedOpenGpu.marketReference?.typicalPrice, 1280);
    assert.equal(enrichedOpenOther.marketReference, undefined);
    assert.equal(enrichedSoldGpu.marketReference, undefined);

    const serviceOn = new ScoutService(scoutDb, () => {}, { externalPrice: source, suggestVariantGroups: async () => [] });
    const serviceOff = new ScoutService(scoutDb, () => {}, { suggestVariantGroups: async () => [] });

    // flipsForAgent attaches compact marketReference on matching open flips only when pcparts is configured.
    const agentOn = serviceOn.flipsForAgent({ status: 'open' });
    const gpuItem = agentOn.open!.items.find((item) => item.id === openGpu.id)!;
    const otherItem = agentOn.open!.items.find((item) => item.id === openOther.id)!;
    assert.equal(gpuItem.marketReference?.productKey, 'gpu:rtx-3070');
    assert.equal(gpuItem.marketReference?.suggestedResale, 1150);
    assert.equal(gpuItem.marketReference?.suggestedResaleBasis, 'OLX PC-parts probable-sale p25');
    assert.equal(otherItem.marketReference, undefined);

    const agentOff = serviceOff.flipsForAgent({ status: 'open' });
    assert.equal(agentOff.open!.items.find((item) => item.id === openGpu.id)!.marketReference, undefined);

    // Seed a learning watch (no own typical yet) with an RTX 3070 listing at 850 zł:
    // pcparts fallback unlocks estimatedNet & flipOpportunities!
    const now = new Date().toISOString();
    scoutDb.prepare(`INSERT INTO watches (id, name, query, sources_json, enabled, next_scan_at, created_at, updated_at)
      VALUES ('w-3070', 'RTX 3070 Watch', 'rtx 3070', '["OLX"]', 1, ?, ?, ?)`).run(now, now, now);
    const inserted = scoutDb.prepare(`INSERT INTO listings (marketplace, listing_id, title, price_pln, url, first_seen_at, last_seen_at)
      VALUES ('OLX', '777001', 'Asus RTX 3070 Dual 8GB', 850, 'https://www.olx.pl/d/oferta/rtx-3070-ID777001.html', ?, ?)`).run(now, now);
    scoutDb.prepare(`INSERT INTO watch_listings (watch_id, listing_id, first_seen_at, last_seen_at, deal_strength, deal_label)
      VALUES ('w-3070', ?, ?, ?, 1, 'Watch')`).run(inserted.lastInsertRowid, now, now);

    // Without pcparts: learning watch has no estimatedNet and no opportunities.
    assert.equal(serviceOff.flipOpportunities().length, 0);

    // With pcparts: learning watch listing surfaces as a flip opportunity clearly labeled as OLX PC-parts.
    const opps = serviceOn.flipOpportunities();
    assert.equal(opps.length, 1);
    assert.equal(opps[0].listingKey, 'OLX:777001');
    assert.equal(opps[0].resaleBasis.source, 'pcparts-market');
    assert.equal(opps[0].resaleBasis.resalePrice, 1150);
    assert.ok(opps[0].estimatedNet > 200);
    assert.equal(opps[0].marketReference?.productKey, 'gpu:rtx-3070');

    // Hatbot's scout_price_reference `best` contract remains untouched (still null because Scout watch has <4 samples).
    const ref = await serviceOn.priceReferenceWithExternal({ query: 'RTX 3070' });
    assert.equal(ref.best, null);
    assert.equal(ref.external?.typicalPrice, 1280);
  } finally {
    pcpartsDb.$client.close();
    scoutDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db';
import { FlipStore } from '../server/flips';
import { ScoutService, ServiceError } from '../server/service';
import { topDealsQuery } from '../src/api';
import { sortSearchListings } from '../src/SearchPage';
import { CONDITION_OPTIONS } from '../src/ui';
import type { Listing } from '../src/types';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'scout-ux-audit-'));
  const db = openDatabase(join(directory, 'scout.sqlite'));
  const service = new ScoutService(db, () => {});
  const flips = new FlipStore(db);
  return {
    db,
    service,
    flips,
    close: () => {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('FlipStore.findByListingKey finds tracked flips and blocks duplicate listingKey', () => {
  const ctx = fixture();
  try {
    assert.equal(ctx.flips.findByListingKey('OLX:123'), null);
    const created = ctx.flips.create({
      title: 'RTX 4070',
      listingKey: 'OLX:123',
      buyChannel: 'OLX',
      boughtOn: '2026-12-07',
      buyPrice: 1850,
    });
    assert.equal(ctx.flips.findByListingKey('OLX:123')?.id, created.id);
    assert.throws(
      () => ctx.flips.create({
        title: 'RTX 4070 duplicate',
        listingKey: 'OLX:123',
        buyChannel: 'OLX',
        boughtOn: '2026-12-07',
        buyPrice: 1800,
      }),
      (error: unknown) => error instanceof ServiceError && error.status === 409,
    );
    // Flips without a listingKey remain unrestricted.
    const manual1 = ctx.flips.create({ title: 'Manual A', buyChannel: 'Other', boughtOn: '2026-12-07', buyPrice: 100 });
    const manual2 = ctx.flips.create({ title: 'Manual B', buyChannel: 'Other', boughtOn: '2026-12-07', buyPrice: 100 });
    assert.notEqual(manual1.id, manual2.id);
  } finally {
    ctx.close();
  }
});

test('notificationsPage returns listingKey, watchId, and url for deal alerts and nulls for test/digest rows', () => {
  const ctx = fixture();
  try {
    const now = new Date().toISOString();
    ctx.db.prepare('INSERT INTO notifications (listing_key, payload_json, status, sent_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'w1:OLX:555:1',
      JSON.stringify({
        embeds: [{ title: 'Steam Deck OLED', url: 'https://www.olx.pl/d/oferta/555', fields: [{ name: 'Below typical', value: '22%' }] }],
        _scout: { watchId: 'w1', listing: { marketplace: 'OLX', listingId: '555', url: 'https://www.olx.pl/d/oferta/555' } },
      }),
      'delivered',
      now,
      now,
    );
    ctx.db.prepare('INSERT INTO notifications (listing_key, payload_json, status, sent_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'Vinted:777',
      JSON.stringify({ embeds: [{ title: 'Legacy alert', url: 'https://www.vinted.pl/items/777' }] }),
      'delivered',
      now,
      now,
    );
    ctx.db.prepare('INSERT INTO notifications (listing_key, payload_json, status, sent_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'test:discord:1',
      JSON.stringify({ test: true, title: 'Test' }),
      'delivered',
      now,
      now,
    );
    ctx.db.prepare('INSERT INTO notifications (listing_key, payload_json, status, sent_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'digest:2026-12-07:discord',
      JSON.stringify({ _scoutDigest: { channel: 'Discord', count: 3 } }),
      'delivered',
      now,
      now,
    );

    const { notifications } = ctx.service.notificationsPage();
    const byTitle = new Map(notifications.map((row) => [row.title, row]));
    const deal = byTitle.get('Steam Deck OLED');
    assert.equal(deal?.listingKey, 'OLX:555');
    assert.equal(deal?.watchId, 'w1');
    assert.equal(deal?.url, 'https://www.olx.pl/d/oferta/555');

    const legacy = byTitle.get('Legacy alert');
    assert.equal(legacy?.listingKey, 'Vinted:777');
    assert.equal(legacy?.url, 'https://www.vinted.pl/items/777');

    const testRow = notifications.find((row) => row.reason.includes('connectivity test'));
    assert.equal(testRow?.listingKey, null);
    assert.equal(testRow?.url, null);

    const digestRow = notifications.find((row) => row.reason.includes('3 deals'));
    assert.ok(digestRow);
    assert.equal(digestRow.listingKey, null);
    assert.equal(digestRow.url, null);
  } finally {
    ctx.close();
  }
});

test('listingsPage variantKey filter isolates a watch variant bucket', () => {
  const ctx = fixture();
  try {
    const now = new Date().toISOString();
    ctx.db.prepare(`INSERT INTO watches (id, name, query, sources_json, enabled, next_scan_at, created_at, updated_at)
      VALUES ('gpu', 'GTX 1660', '1660', '["OLX"]', 1, ?, ?, ?)`).run(now, now, now);
    const l1 = ctx.db.prepare('INSERT INTO listings (marketplace, listing_id, title, price_pln, url, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('OLX', 'a', 'GTX 1660 Super', 500, 'https://www.olx.pl/d/oferta/a', now, now).lastInsertRowid;
    const l2 = ctx.db.prepare('INSERT INTO listings (marketplace, listing_id, title, price_pln, url, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('OLX', 'b', 'GTX 1660 Plain', 400, 'https://www.olx.pl/d/oferta/b', now, now).lastInsertRowid;
    ctx.db.prepare('INSERT INTO watch_listings (watch_id, listing_id, variant_key, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run('gpu', l1, '1660-super', now, now);
    ctx.db.prepare('INSERT INTO watch_listings (watch_id, listing_id, variant_key, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)').run('gpu', l2, '__other__', now, now);

    const superOnly = ctx.service.listingsPage({ watchId: 'gpu', variantKey: '1660-super' });
    assert.deepEqual(superOnly.listings.map((item) => item.listingId), ['a']);

    const otherOnly = ctx.service.listingsPage({ watchId: 'gpu', variantKey: '__other__' });
    assert.deepEqual(otherOnly.listings.map((item) => item.listingId), ['b']);
  } finally {
    ctx.close();
  }
});

test('sortSearchListings orders by price, newest posted, and negotiable first', () => {
  const rows = [
    { id: '1', price: 300, postedAt: '2026-12-05T10:00:00Z', observedAt: '2026-12-07T10:00:00Z', priceNegotiable: false },
    { id: '2', price: 450, postedAt: '2026-12-07T09:00:00Z', observedAt: '2026-12-07T10:00:00Z', priceNegotiable: true },
    { id: '3', price: 350, postedAt: '2026-12-06T12:00:00Z', observedAt: '2026-12-07T10:00:00Z', priceNegotiable: null },
  ] as unknown as Listing[];

  assert.deepEqual(sortSearchListings(rows, 'price').map((item) => item.id), ['1', '3', '2']);
  assert.deepEqual(sortSearchListings(rows, 'newest').map((item) => item.id), ['2', '3', '1']);
  assert.deepEqual(sortSearchListings(rows, 'negotiable').map((item) => item.id), ['2', '3', '1']);
});

test('topDealsQuery supports marketplace shorthand, watchId, and untriagedOnly; CONDITION_OPTIONS includes Used', () => {
  assert.equal(topDealsQuery('OLX').marketplace, 'OLX');
  const filtered = topDealsQuery({ marketplace: 'Vinted', watchId: 'w1', untriagedOnly: true });
  assert.equal(filtered.marketplace, 'Vinted');
  assert.equal(filtered.watchId, 'w1');
  assert.equal(filtered.decision, 'none');
  assert.ok(CONDITION_OPTIONS.includes('Used'));
  assert.ok(CONDITION_OPTIONS.includes('Any'));
  assert.ok(CONDITION_OPTIONS.includes('New'));
});

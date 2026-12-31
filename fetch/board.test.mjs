// node --test fetch/
// The cases of the Apple TV's scripts/tv_board_test.swift, ported, plus the run itself
// against a fake Lemon Squeezy (pacing of parts, 429, failures, no names kept).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as B from './board.mjs';
import { fixtureBoard } from './fixture.mjs';

const DAY = 86_400_000;
const utc = (s) => Date.parse(s);
const day0 = (s) => utc(s + 'T00:00:00Z');

/** `cents` on every UTC day from..through. */
function flat(cents, from, through) {
  const daily = {};
  for (let d = day0(from); d <= day0(through); d += DAY) daily[B.dayKey(d)] = cents;
  return daily;
}

function row(id, status, o = {}) {
  return {
    id, status, priceId: o.priceId ?? null, quantity: o.quantity ?? null,
    renewsAt: o.renewsAt ? utc(o.renewsAt) : null, endsAt: o.endsAt ? utc(o.endsAt) : null,
    trialEndsAt: o.trialEndsAt ? utc(o.trialEndsAt) : null, createdAt: o.createdAt ? utc(o.createdAt) : null,
    updatedAt: o.updatedAt ? utc(o.updatedAt) : null, planHint: null,
  };
}

test('forecast', () => {
  const december = flat(10_000, '2026-12-01', '2026-12-31');
  assert.equal(B.forecast(december, utc('2026-12-01T18:00:00Z')), null, 'day 1 has no complete day');
  assert.equal(B.forecast(december, utc('2026-12-15T12:00:00Z')), 310_000, 'mid-month = complete-day average x 31');
  assert.equal(B.forecast({ ...december, '2026-12-15': 9_999_999 }, utc('2026-12-15T12:00:00Z')), 310_000, "ignores today's partial day");
  assert.equal(B.forecast({ ...december, '2026-12-30': 40_000 }, utc('2026-12-31T23:00:00Z')), 341_000, 'last day uses 30 complete days');
  assert.equal(B.forecast(flat(10_000, '2026-11-01', '2026-11-30'), utc('2026-11-16T01:00:00Z')), 300_000, "month's own length");
  const hole = { ...december };
  delete hole['2026-12-07'];
  assert.equal(B.forecast(hole, utc('2026-12-15T12:00:00Z')), null, 'a missing complete day gives null');
});

test('comparisons: running totals, last 7 days, yesterday, ledger priors, percent', () => {
  const now = utc('2026-12-22T15:00:00Z');
  const full = flat(10_000, '2026-10-01', '2026-12-22');
  const totals = B.monthRunningTotals(full, now);
  assert.equal(totals.thisMonth.length, 22);
  assert.equal(totals.thisMonth.at(-1), 220_000);
  assert.equal(totals.lastMonth.length, 30);
  assert.equal(totals.lastMonth.at(-1), 300_000);
  const noToday = { ...full };
  delete noToday['2026-12-22'];
  assert.equal(B.monthRunningTotals(noToday, now).thisMonth.length, 21, 'stops at yesterday when today is unknown');
  const missingLast = { ...full };
  delete missingLast['2026-11-30'];
  assert.equal(B.monthRunningTotals(missingLast, now), null);

  const rows = B.last7Rows({ ...full, '2026-12-21': 25_000, '2026-12-14': 5_000 }, now);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].day, day0('2026-12-15'));
  assert.deepEqual(rows[6], { day: day0('2026-12-21'), cents: 25_000, weekBeforeCents: 5_000 });
  const missingWeekBefore = { ...full };
  delete missingWeekBefore['2026-12-08'];
  assert.equal(B.last7Rows(missingWeekBefore, now), null);

  assert.equal(B.yesterday(full, now), 10_000);
  assert.equal(B.yesterday({}, now), null);

  const ledger = flat(1_000, '2025-01-01', '2026-12-21');
  assert.equal(B.yearToDate(ledger, 500, now), 355 * 1_000 + 500, 'Jan 1 ... yesterday + today');
  assert.equal(B.sameWeekdayLastYear(ledger, now), 1_000, '364 days back');
  assert.equal(B.yearToDatePrior(ledger, now), 355 * 1_000 + 625, 'last year, last day prorated 15/24');
  const ledgerHole = { ...ledger };
  delete ledgerHole['2025-06-01'];
  assert.equal(B.yearToDatePrior(ledgerHole, now), null);
  assert.equal(B.yearToDate({}, 500, now), null);
  assert.equal(B.yearToDate({}, 500, utc('2027-01-01T10:00:00Z')), 500, 'Jan 1 is today only');
  assert.equal(B.sameWeekdayLastYear({}, now), null);

  assert.equal(B.percentChange(150, 100), 50);
  assert.equal(B.percentChange(150, null), null);
  assert.equal(B.percentChange(150, 0), null);
});

test('best day and weekday averages', () => {
  const now = utc('2026-12-22T15:00:00Z');
  const daily = { ...flat(10_000, '2026-10-01', '2026-12-22'), '2026-12-10': 70_000, '2026-12-22': 900_000, '2026-11-21': 800_000 };
  assert.deepEqual(B.bestDay(daily, now), { day: day0('2026-12-10'), cents: 70_000 }, 'highest complete day of the last 30, not today, not 31 back');
  const hole = { ...daily };
  delete hole['2026-11-25'];
  assert.equal(B.bestDay(hole, now), null);

  const weekly = flat(10_000, '2026-10-01', '2026-12-21');
  for (const key of Object.keys(weekly)) if (new Date(day0(key)).getUTCDay() === 1) weekly[key] = 20_000;
  weekly['2026-12-20'] = 90_000; // one Sunday at $900: 100 + 800/8 = 200
  assert.deepEqual(B.weekdayAverages(weekly, now), [20_000, 20_000, 10_000, 10_000, 10_000, 10_000, 10_000], 'Sunday first');
  delete weekly['2026-10-27'];
  assert.equal(B.weekdayAverages(weekly, now), null, 'a missing day inside the 56 gives null');
});

test('paid time buckets and stayed days', () => {
  const edges = [[0, 0], [29, 0], [30, 1], [89, 1], [90, 2], [179, 2], [180, 3], [359, 3], [360, 4], [2000, 4]];
  for (const [days, bucket] of edges) assert.equal(B.stayedBucket(days), bucket, `${days} d -> ${B.STAYED_LABELS[bucket]}`);
  assert.deepEqual(B.stayedBuckets([1, 29, 30, 95, 200, 400, 365]), [2, 1, 1, 1, 2]);
  const stayed = row('1', 'cancelled', { endsAt: '2026-03-02T00:00:00Z', createdAt: '2026-01-01T00:00:00Z' });
  assert.equal(B.stayedDays(stayed, utc('2026-12-22T00:00:00Z')), 60, 'signup to ends_at');
});

test('dedupe with a duplicated id and a wrong-status row, then the plan split and MRR', () => {
  const rows = [
    row('1', 'active', { priceId: 10 }),
    row('2', 'paused', { priceId: 11 }),
    row('1', 'active', { priceId: 10 }), // page-boundary duplicate
    row('3', 'expired', { priceId: 10 }), // wrong status under a live filter
    row('4', 'past_due', { priceId: 11 }),
    row('5', 'on_trial', { priceId: 12 }),
    row('6', null, { priceId: 10 }),
  ];
  const live = B.dedupe(rows, B.LIVE_STATUSES);
  assert.deepEqual(live.map((r) => r.id), ['1', '2', '4', '5']);
  const prices = {
    10: { unitPrice: 9_900, intervalUnit: 'year', intervalQuantity: 1 },
    11: { unitPrice: 1_500, intervalUnit: 'month', intervalQuantity: 1 },
  };
  const split = B.planSplit(live, prices);
  assert.deepEqual([split.annual, split.monthly, split.pastDue, split.other, split.total], [1, 1, 1, 1, 4]);
  // 9900/12 = 825 (truncated), paused 1500, past due 1500, unpriced skipped.
  assert.equal(B.calculateMRR(live, prices), 825 + 1_500 + 1_500);
  assert.equal(B.calculateMRR([row('w', 'active', { priceId: 13, quantity: 2 })], { 13: { unitPrice: 500, intervalUnit: 'week', intervalQuantity: 1 } }),
    Math.round(1000 / (7 / 30.417)), 'weekly normalised with 30.417, times quantity');
});

test('renewals due across a month end', () => {
  const now = utc('2026-12-30T12:00:00Z');
  const prices = { 10: { unitPrice: 1_500, intervalUnit: 'month', intervalQuantity: 1 } };
  const rows = [
    row('a', 'active', { priceId: 10, renewsAt: '2026-12-30T08:00:00Z' }), // already past
    row('b', 'active', { priceId: 10, renewsAt: '2026-12-30T20:00:00Z' }),
    row('c', 'active', { priceId: 10, quantity: 2, renewsAt: '2026-12-31T23:59:59Z' }),
    row('d', 'active', { priceId: 10, renewsAt: '2027-01-01T00:00:00Z' }),
    row('e', 'active', { priceId: 99, renewsAt: '2027-01-01T05:00:00Z' }), // no cached price
    row('f', 'cancelled', { priceId: 10, renewsAt: '2027-01-02T00:00:00Z' }),
    row('g', 'active', { priceId: 10, renewsAt: '2027-01-28T23:00:00Z' }),
    row('h', 'active', { priceId: 10, renewsAt: '2027-01-29T00:00:00Z' }), // past the window
  ];
  const days = B.renewalsDue(rows, prices, now);
  assert.equal(days.length, 30);
  assert.equal(days[0].day, day0('2026-12-30'));
  assert.equal(days[29].day, day0('2027-01-28'));
  assert.deepEqual(days[0], { day: day0('2026-12-30'), count: 1, expectedCents: 1_500 });
  assert.deepEqual(days[1], { day: day0('2026-12-31'), count: 1, expectedCents: 3_000 });
  assert.deepEqual(days[2], { day: day0('2027-01-01'), count: 2, expectedCents: null });
  assert.equal(days[29].count, 1);
  assert.equal(days.reduce((s, d) => s + d.count, 0), 5);
});

test('cancellations: leavers, paid shares, at risk', () => {
  const now = utc('2026-12-22T12:00:00Z');
  const cancelled = [
    row('1', 'cancelled', { endsAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-22T01:00:00Z' }),
    row('2', 'cancelled', { endsAt: '2027-01-10T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z' }),
    row('3', 'cancelled', { endsAt: '2027-03-01T00:00:00Z', updatedAt: '2026-12-15T23:59:00Z' }),
  ];
  const expired = [row('2', 'expired'), row('7', 'expired'), row('7', 'expired'), row('8', 'expired')];
  assert.deepEqual(B.leavers(cancelled, expired).map((r) => `${r.id}:${r.status}`), ['1:cancelled', '2:cancelled', '3:cancelled', '7:expired', '8:expired']);
  const shares = B.paidShares([10, 20, 30, 25, 15]);
  assert.deepEqual(shares.underOneMonth, { count: 10, percent: 10 });
  assert.deepEqual(shares.twoMonthsOrLess, { count: 30, percent: 30 });
  assert.equal(B.paidShares([1, 1, 1]).underOneMonth.percent, 33);
  assert.equal(B.paidShares([0, 0, 0, 0, 0]), null);
  const live = [row('4', 'past_due'), row('5', 'on_trial', { trialEndsAt: '2026-12-27T00:00:00Z' }), row('6', 'on_trial', { trialEndsAt: '2027-01-27T00:00:00Z' })];
  assert.deepEqual(B.atRisk(live, cancelled, now), { pastDue: 1, trialsEnding7d: 1, ending7d: 1, ending30d: 2 });
  assert.deepEqual(B.latestCancelled(cancelled).map((r) => r.id), ['1', '2', '3'], 'newest updated_at first');
});

test('windows: 30-day split, month to date and priors at the same UTC time of day', () => {
  const now = utc('2026-12-22T15:00:00Z');
  const ev = (id, at, cents) => ({ id, at: utc(at), cents });
  const orders = [
    ev('o1', '2026-12-22T10:00:00Z', 1000), // today, this month, 30d, last 7
    ev('o2', '2026-12-09T14:00:00Z', 2000), // prior last 7: Dec 9 00:00 .. Dec 15 15:00
    ev('o3', '2026-12-15T16:00:00Z', 4000), // after Dec 15 15:00: not in that prior; in last 7
    ev('o4', '2026-11-22T14:59:00Z', 300),  // MTD prior (Nov 1 .. Nov 22 15:00) and 30d? no: before Nov 22 00:00 + ...
    ev('o5', '2026-11-01T00:00:00Z', 50),   // MTD prior and 30d prior window
  ];
  const invoices = [ev('i1', '2026-11-22T15:01:00Z', 7)]; // just after the MTD prior's end
  const w = B.computeWindows(orders, invoices, now);
  // 30 days: Nov 22 00:00 on.
  assert.equal(w.newOrders30dCents, 1000 + 2000 + 4000 + 300);
  assert.equal(w.renewals30dCents, 7);
  assert.equal(w.monthToDateCents, 7000);
  assert.equal(w.last7PriorCents, 2000);
  assert.equal(w.monthToDatePriorCents, 300 + 50);
  // Prior 30 days: Oct 22 00:00 .. Nov 21 15:00.
  assert.equal(w.newOrders30dPriorCents, 50);
  assert.equal(w.renewals30dPriorCents, 0);
  assert.equal(Object.keys(w.days).length, 61, '62 days minus today');
  assert.equal(w.days['2026-12-15'], 4000);
  assert.equal(w.days['2026-12-01'], 0, 'a day without a sale is 0');
  assert.equal(w.days['2026-12-22'], undefined, 'today is not a completed day');
});

test('encryption round trip, and a wrong key fails', () => {
  const key = randomBytes(32);
  const text = JSON.stringify({ hello: 'board', n: 1 });
  const box = B.encrypt(key, text);
  assert.deepEqual(Object.keys(JSON.parse(box)), ['v', 'iv', 'ct']);
  assert.equal(Buffer.from(JSON.parse(box).iv, 'base64').length, 12);
  assert.equal(B.decrypt(key, box), text);
  assert.throws(() => B.decrypt(randomBytes(32), box));
  assert.equal(B.decodeKey(key.toString('base64url')).equals(key), true, 'base64url keys are accepted too');
  assert.equal(B.decodeKey('c2hvcnQ='), null, 'a short key is refused');
});

// MARK: - The run against a fake Lemon Squeezy

const NOW = utc('2026-12-22T15:00:00Z');
const iso = (t) => new Date(t).toISOString().replace('.000Z', '.000000Z');

function fakeStore() {
  const orders = [];
  const invoices = [];
  // One $10 order a day for 400 days (history), plus today's two.
  for (let i = 1; i <= 400; i++) {
    orders.push({ id: `o${i}`, attributes: { status: 'paid', total_usd: 1000, created_at: iso(B.dayStart(NOW) - i * DAY + 3_600_000), user_name: 'Pat Person', user_email: 'pat@example.com' } });
  }
  orders.push({ id: 'oa', attributes: { status: 'paid', total_usd: 2500, created_at: iso(NOW - 3_600_000), user_name: 'Pat Person', user_email: 'pat@example.com' } });
  orders.push({ id: 'ob', attributes: { status: 'refunded', total_usd: 9999, created_at: iso(NOW - 2_000_000), user_email: 'pat@example.com' } });
  invoices.push({ id: 'ia', attributes: { status: 'paid', billing_reason: 'renewal', total_usd: 1500, subscription_id: 1, created_at: iso(NOW - 7_200_000) } });
  invoices.push({ id: 'ib', attributes: { status: 'paid', billing_reason: 'initial', total_usd: 2500, subscription_id: 2, created_at: iso(NOW - 3_600_000) } });
  invoices.push({ id: 'ic', attributes: { status: 'refunded', billing_reason: 'renewal', total_usd: 800, subscription_id: 3, created_at: iso(NOW - 600_000) } });
  const sub = (id, status, priceId, extra = {}) => ({
    id: String(id),
    attributes: { status, store_id: 140224, user_name: 'Pat Person', user_email: 'pat@example.com', card_last_four: '4242', product_name: 'Tokscript', variant_name: 'Pro',
      first_subscription_item: { price_id: priceId, quantity: 1 }, created_at: iso(NOW - 100 * DAY), updated_at: iso(NOW - DAY),
      renews_at: iso(NOW + 2 * DAY), ends_at: null, trial_ends_at: null, ...extra },
  });
  const subs = {
    active: [sub(1, 'active', 10), sub(2, 'active', 11), sub(1, 'active', 10), sub(9, 'expired', 10, { ends_at: iso(NOW - 10 * DAY) })],
    on_trial: [],
    past_due: [sub(3, 'past_due', 11)],
    paused: [sub(4, 'paused', 11)],
    cancelled: [sub(5, 'cancelled', 11, { ends_at: iso(NOW + 3 * DAY) }), sub(6, 'cancelled', 10, { ends_at: iso(NOW + 40 * DAY) })],
    expired: [sub(7, 'expired', 11, { ends_at: iso(NOW - 10 * DAY) }), sub(5, 'expired', 11)],
  };
  const prices = { 10: { unit_price: 12_000, renewal_interval_unit: 'year', renewal_interval_quantity: 1 }, 11: { unit_price: 1_500, renewal_interval_unit: 'month', renewal_interval_quantity: 1 } };
  const storeData = { id: B.STORE_ID, attributes: { total_revenue: 678_910 } };
  return { orders, invoices, subs, prices, storeData };
}

/** A fetch that answers like Lemon Squeezy; `fail(url)` may return a status to send instead. */
function fakeFetch(store, { fail } = {}) {
  const calls = [];
  const page = (list, url) => {
    const n = Number(url.searchParams.get('page[number]') ?? 1);
    const sorted = url.searchParams.get('sort') === '-createdAt' ? [...list].sort((a, b) => Date.parse(b.attributes.created_at) - Date.parse(a.attributes.created_at)) : list;
    const lastPage = Math.max(1, Math.ceil(sorted.length / 100));
    return { data: sorted.slice((n - 1) * 100, n * 100), meta: { page: { currentPage: n, lastPage } }, links: { next: n < lastPage ? 'next' : null } };
  };
  const fetchImpl = async (href, init) => {
    assert.match(init.headers.Authorization, /^Bearer /);
    const url = new URL(href);
    calls.push(url.pathname + url.search);
    const status = fail?.(url, calls.length);
    if (status) return new Response('{}', { status, headers: status === 429 ? { 'Retry-After': '120' } : {} });
    let body;
    if (url.pathname === `/v1/stores/${B.STORE_ID}`) body = { data: store.storeData };
    else if (url.pathname === '/v1/orders') body = page(store.orders, url);
    else if (url.pathname === '/v1/subscription-invoices') {
      const subId = url.searchParams.get('filter[subscription_id]');
      body = page(subId ? store.invoices.filter((i) => String(i.attributes.subscription_id) === subId) : store.invoices, url);
    } else if (url.pathname === '/v1/subscriptions') {
      const all = Object.values(store.subs).flat();
      body = page(all, url);
      body.meta.page.total = new Set(all.map(r => r.id)).size;
    }
    else if (url.pathname.startsWith('/v1/prices/')) body = { data: { id: url.pathname.split('/').pop(), attributes: store.prices[url.pathname.split('/').pop()] } };
    else return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetchImpl, calls };
}

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'board-test-'));
  const key = randomBytes(32);
  const env = { LS_KEY: 'test-key', DATA_KEY: key.toString('base64') };
  const opts = (fetchImpl, now = NOW) => ({ env, fetchImpl, now, root, sleep: async () => {}, minIntervalMs: 0, log: () => {} });
  const read = async (name) => B.decrypt(key, await readFile(path.join(root, name), 'utf8'));
  return { root, key, opts, read };
}

test('first run publishes a full board, keeps no names, then routine runs fetch only today', async () => {
  const { opts, read } = await setup();
  const store = fakeStore();
  const first = fakeFetch(store);
  assert.equal(await B.run(opts(first.fetchImpl)), 0);
  const plain = await read('site/data.enc');
  const statePlain = await read('state.enc');
  for (const text of [plain, statePlain]) {
    assert.doesNotMatch(text, /Pat Person|pat@example\.com|4242/, 'no name, email or card kept');
  }
  const board = JSON.parse(plain);
  assert.equal(board.today.todayCents, 2500 + 1500, 'paid orders + non-initial paid invoices since 00:00 UTC');
  assert.equal(board.subscribers.count, 4, 'deduped id 1, dropped the expired row under active');
  assert.equal(board.mrr.mrrCents, 1000 + 1500 + 1500 + 1500);
  assert.equal(board.arr.arrCents, 5500 * 12);
  assert.deepEqual([board.planSplit.annual, board.planSplit.monthly, board.planSplit.pastDue], [1, 2, 1]);
  assert.equal(board.breakdown.yesterdayCents, 1000);
  assert.equal(board.breakdown.sameDayLastYearCents, 1000);
  assert.equal(board.breakdown.allTimeCents, store.storeData.attributes.total_revenue, 'store total, distinct from the paid-event ledger');
  assert.equal(board.thisYear.ytdCents, 355 * 1000 + 4000);
  assert.equal(board.revenue30.bars.length, 31);
  assert.equal(board.revenue30.bars.at(-1).cents, 4000);
  assert.equal(board.cancellations.inPaidTime, 2);
  assert.equal(board.cancellations.rows.length, 2);
  assert.equal(board.atRisk.ending7d, 1);
  assert.equal(board.atRisk.ending30d, 1);
  assert.equal(board.today.salesLast3h, 2, 'two sales in the last 3 h (the initial invoice is an order already)');
  assert.ok(first.calls.some((c) => c.startsWith('/v1/prices/10')));
  assert.equal(first.calls.filter((c) => c.startsWith('/v1/prices/')).length, 2, 'each price once');

  // Same keys as the fixture board, so the page draws both the same way.
  const shape = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, shape(o[k])])) : null);
  assert.deepEqual(Object.keys(shape(board)), Object.keys(shape(fixtureBoard(NOW))));

  store.orders.push(order('new', NOW + 60_000));
  store.invoices[0].attributes.status = 'refunded';
  const routine = fakeFetch(store);
  assert.equal(await B.run(opts(routine.fetchImpl, NOW + 5 * 60_000)), 0);
  assert.equal(routine.calls.length, 2, 'five minutes later: only today orders and today invoices');
  assert.ok(routine.calls[0].startsWith('/v1/orders') && routine.calls[1].startsWith('/v1/subscription-invoices'));
  const updated = JSON.parse(await read('site/data.enc'));
  assert.equal(updated.today.todayCents, 3500);
  assert.equal(updated.revenue30.thirtyDayCents, 30 * 1000 + 3500);
  assert.equal(updated.breakdown.newOrders30dCents, 30 * 1000 + 3500);
  assert.equal(updated.breakdown.renewals30dCents, 0);
  assert.equal(updated.revenue30.monthToDateCents, 21 * 1000 + 3500);
  assert.equal(updated.forecast.monthToDateCents, updated.revenue30.monthToDateCents);
  assert.equal(updated.monthVsLast.thisMonth.at(-1), updated.revenue30.monthToDateCents);

  const details = fakeFetch(store);
  assert.equal(await B.run(opts(details.fetchImpl, NOW + 10 * 60_000)), 0);
  assert.equal(details.calls.filter(c => c.startsWith('/v1/subscriptions?')).length, 1, 'one store-wide scan');
  assert.ok(details.calls.some(c => c.includes('store_id]=140224') && c.includes('sort=createdAt')));
  assert.ok(details.calls.includes(`/v1/stores/${B.STORE_ID}`));
  assert.ok(!details.calls.some((c) => c.startsWith('/v1/prices/')), 'prices are cached');
  assert.equal(JSON.parse(await read('site/data.enc')).revenue30.thirtyDayCents, updated.revenue30.thirtyDayCents);
});

test('one MRR excludes expired and duplicate rows regardless of filter', async () => {
  const { opts, read } = await setup();
  const store = fakeStore();
  const active = store.subs.active;
  const expired = active.pop();
  expired.attributes.first_subscription_item.price_id = 12;
  store.prices[12] = { unit_price: 714, renewal_interval_unit: 'month', renewal_interval_quantity: 1 };
  store.subs.past_due.push(expired, expired, active[0]);
  const fake = fakeFetch(store);
  assert.equal(await B.run(opts(fake.fetchImpl)), 0);
  const board = JSON.parse(await read('site/data.enc'));
  assert.deepEqual(board.mrr, { mrrCents: 5500, source: 'subscriptions' });
  assert.equal(board.subscribers.count, 4);
  assert.equal(board.arr.arrCents, 5500 * 12);
  assert.equal(board.planSplit.total, 4);
  assert.equal(board.renewalsDue.totalCount, 2);
  assert.equal(board.atRisk.pastDue, 1);
  assert.equal(fake.calls.filter((c) => c === '/v1/prices/12').length, 0, 'no expired price needed');
});

test('a recent legacy cache refreshes missing annual and revenue fields before publishing', async () => {
  const { opts, read, root, key } = await setup();
  const store = fakeStore();
  assert.equal(await B.run(opts(fakeFetch(store).fetchImpl)), 0);
  const state = JSON.parse(await read('state.enc'));
  delete state.subs.arrCents;
  delete state.windows.todayOrdersCents;
  delete state.windows.todayRenewalsCents;
  delete state.windows.allTimeCents;
  await writeFile(path.join(root, 'state.enc'), B.encryptState(key, state));
  const refresh = fakeFetch(store);
  assert.equal(await B.run(opts(refresh.fetchImpl, NOW + 60_000)), 0);
  const board = JSON.parse(await read('site/data.enc'));
  assert.equal(board.mrr.mrrCents, 5500);
  assert.equal(board.arr.arrCents, 66000);
  assert.equal(board.breakdown.allTimeCents, store.storeData.attributes.total_revenue);
  assert.ok(refresh.calls.some((c) => c.startsWith('/v1/subscriptions?')));
  assert.ok(!refresh.calls.some((c) => c.includes('status]=cancelled')), 'other fresh details kept');
});

test('store revenue requires a matching store id and integer cents, including zero', async () => {
  const client = (id, cents) => ({ get: async () => ({ data: { id, attributes: { total_revenue: cents } } }) });
  await assert.rejects(B.fetchAllTimeCents(client('wrong', 100)), /unexpected store id/);
  for (const invalid of [null, undefined, '100', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(B.fetchAllTimeCents(client(B.STORE_ID, invalid)), /invalid total_revenue/);
  }
  assert.equal(await B.fetchAllTimeCents(client(B.STORE_ID, 0)), 0);
});

test('a 429 publishes nothing, keeps the last data, and blocks the next runs without sending', async () => {
  const { root, opts, read } = await setup();
  const store = fakeStore();
  assert.equal(await B.run(opts(fakeFetch(store).fetchImpl)), 0);
  const before = await readFile(path.join(root, 'site/data.enc'), 'utf8');

  const limited = fakeFetch(store, { fail: (url) => (url.pathname === '/v1/subscription-invoices' ? 429 : 0) });
  assert.equal(await B.run(opts(limited.fetchImpl, NOW + 10 * 60_000)), 2);
  assert.equal(limited.calls.length, 2, 'stops at the 429: no retry');
  assert.equal(await readFile(path.join(root, 'site/data.enc'), 'utf8'), before, 'data.enc untouched');
  assert.ok(JSON.parse(await read('state.enc')).blockedUntil > Date.now() + 100_000, 'Retry-After 120 s kept in the state');

  const blocked = fakeFetch(store);
  assert.equal(await B.run(opts(blocked.fetchImpl, NOW + 11 * 60_000)), 3);
  assert.equal(blocked.calls.length, 0, 'nothing sent while blocked');
});

test('a failing page is tried 3 times, then the run fails and publishes nothing', async () => {
  const { root, opts } = await setup();
  const failing = fakeFetch(fakeStore(), { fail: (url) => (url.pathname === '/v1/subscriptions' ? 500 : 0) });
  assert.equal(await B.run(opts(failing.fetchImpl)), 1);
  assert.equal(failing.calls.filter((c) => c.startsWith('/v1/subscriptions')).length, 3);
  await assert.rejects(readFile(path.join(root, 'site/data.enc')), 'no data.enc on a first run that failed');
});

test('a missing or short DATA_KEY stops before any request', async () => {
  const { root } = await setup();
  const calls = fakeFetch(fakeStore());
  assert.equal(await B.run({ env: { LS_KEY: 'k', DATA_KEY: 'c2hvcnQ=' }, fetchImpl: calls.fetchImpl, root, log: () => {} }), 1);
  assert.equal(calls.calls.length, 0);
});

test('fixture board is drawable: every card present', async () => {
  const b = fixtureBoard(NOW);
  for (const k of ['today', 'mrr', 'arr', 'forecast', 'subscribers', 'thisYear', 'revenue30', 'monthVsLast', 'planSplit', 'renewalsDue', 'breakdown', 'atRisk', 'cancellations', 'weekday', 'last7', 'renewals7']) {
    assert.ok(b[k], k);
  }
  assert.equal(b.revenue30.bars.length, 31);
  assert.equal(b.renewalsDue.days.length, 30);
});

// MARK: - Fix round: malformed responses, resumable history, retired rows, padding, staleness

/** A client whose pages are given directly; a page gets lastPage 1 unless it has meta or `bare`. */
const pagesClient = (pages) => ({
  get: async (q) => {
    const p = pages[Number(new URLSearchParams(q.split('?')[1]).get('page[number]')) - 1];
    if (!p || p.bare || 'meta' in p) return p;
    return { ...p, meta: { page: { lastPage: 1 } } };
  },
});
const order = (id, at, extra = {}) => ({ id, attributes: { status: 'paid', total_usd: 1000, created_at: iso(at), ...extra } });

test('malformed responses throw instead of becoming 0', async () => {
  const at = NOW - 3_600_000;
  await assert.rejects(B.fetchPaidOrders(pagesClient([{ data: null }]), 0), /malformed response \(data is not a list\)/);
  await assert.rejects(B.fetchPaidOrders(pagesClient([{ errors: [] }]), 0), /malformed/);
  await assert.rejects(B.fetchPaidOrders(pagesClient([{ data: [order('a', at)], bare: true }]), 0), /no meta.page.lastPage/);
  await assert.rejects(B.fetchPaidOrders(pagesClient([{ data: [order('a', at, { total_usd: null })], meta: { page: { lastPage: 1 } } }]), 0), /no total_usd/);
  await assert.rejects(B.fetchPaidOrders(pagesClient([{ data: [order('a', at, { created_at: null })] }]), 0), /created_at/);
  await assert.rejects(B.fetchPaidOrders(pagesClient([{ data: [{ id: 'a', attributes: { total_usd: 1, created_at: iso(at) } }] }]), 0), /status/);
  // lastPage 3 but page 1 is short: a page went missing, not the end.
  await assert.rejects(B.fetchPaidOrders(pagesClient([{ data: [order('a', at)], meta: { page: { lastPage: 3 } } }]), 0), /short page before the last/);
  await assert.rejects(B.fetchSubscriptions(pagesClient([{ data: 'x' }]), 'active'), /malformed/);
  await assert.rejects(B.fetchPaidCents(pagesClient([{ data: [{ attributes: { status: 'paid', total_usd: null } }] }]), '5'), /no total_usd/);
  // A refunded order without an amount is skipped, not a failure.
  assert.deepEqual(await B.fetchPaidOrders(pagesClient([{ data: [order('a', at), order('b', at, { status: 'refunded', total_usd: null })], meta: { page: { lastPage: 1 } } }]), 0),
    [{ id: 'a', at, cents: 1000 }]);

  const { root, opts } = await setup();
  const store = fakeStore();
  const broken = fakeFetch(store);
  const malformed = async (href, init) => (new URL(href).pathname === '/v1/subscriptions' ? new Response('{"data":{}}', { status: 200 }) : broken.fetchImpl(href, init));
  assert.equal(await B.run(opts(malformed)), 1);
  await assert.rejects(readFile(path.join(root, 'site/data.enc')), 'nothing published');
});

test('a failed history page resumes there next run, after a back-off', async () => {
  const { opts, read } = await setup();
  const store = fakeStore();
  const pageOf = (c) => new URLSearchParams(c.split('?')[1]).get('page[number]');
  let failing = true;
  const flaky = fakeFetch(store, { fail: (url) => (failing && url.pathname === '/v1/orders' && url.searchParams.get('page[number]') === '3' ? 500 : 0) });
  assert.equal(await B.run(opts(flaky.fetchImpl)), 1);
  const saved = JSON.parse(await read('state.enc'));
  assert.equal(saved.history.orders.next, 3, 'pages 1 and 2 kept');
  assert.equal(Object.keys(saved.history.orders.events).length, 199, '200 rows minus one refunded');
  assert.equal(saved.failures.count, 1);

  const waiting = fakeFetch(store);
  assert.equal(await B.run(opts(waiting.fetchImpl, NOW + 5 * 60_000)), 4, 'backing off');
  assert.equal(waiting.calls.length, 0);

  failing = false;
  const resumed = fakeFetch(store);
  assert.equal(await B.run(opts(resumed.fetchImpl, NOW + 10 * 60_000)), 0);
  const orderPages = resumed.calls.filter((c) => c.startsWith('/v1/orders')).map(pageOf);
  assert.deepEqual(orderPages, ['1', '3', '4', '5', '1'], "today's page 1, history from page 3, then the 62-day window (resumed walk)");
  const board = JSON.parse(await read('site/data.enc'));
  const after = JSON.parse(await read('state.enc'));
  assert.equal(Object.values(after.ledger).reduce((s, cents) => s + cents, board.today.todayCents),
    400 * 1000 + 4000, 'no order lost or counted twice');
  assert.equal(after.history, null);
  assert.equal(after.failures, null, 'a published run clears the back-off');
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(B.backoffMinutes), [10, 20, 40, 60, 60, 60]);
});

test('a successful run logs exactly one line, and paths carry no values', async () => {
  const { opts } = await setup();
  const lines = [];
  assert.equal(await B.run({ ...opts(fakeFetch(fakeStore()).fetchImpl), log: (l) => lines.push(l) }), 0);
  assert.deepEqual(lines, ['published ok'], 'exactly one line');
  const quiet = [];
  assert.equal(await B.run({ ...opts(fakeFetch(fakeStore()).fetchImpl, NOW + 60_000), log: (l) => quiet.push(l) }), 0);
  assert.deepEqual(quiet, ['published ok']);
  assert.equal(B.pathLabel('/prices/123'), '/prices/:id');
  assert.equal(B.pathLabel('/orders?filter[store_id]=1&page[number]=2'), '/orders');
});

test('a cancelled row whose paid time ended moves to expired', () => {
  const now = utc('2026-12-22T12:00:00Z');
  const cancelled = { at: now, rows: [row('1', 'cancelled', { endsAt: '2026-12-22T11:00:00Z' }), row('2', 'cancelled', { endsAt: '2027-01-02T00:00:00Z' }), row('3', 'cancelled')] };
  const expired = { at: now, rows: [row('9', 'expired')] };
  B.retireEnded(cancelled, expired, now);
  assert.deepEqual(cancelled.rows.map((r) => r.id), ['2', '3']);
  assert.deepEqual(expired.rows.map((r) => `${r.id}:${r.status}`), ['9:expired', '1:expired']);
  B.retireEnded({ rows: [row('9', 'cancelled', { endsAt: '2026-12-01T00:00:00Z' })] }, expired, now);
  assert.equal(expired.rows.filter((r) => r.id === '9').length, 1, 'no duplicate when already expired');
});

test('data.enc is padded to a fixed 16 KB', () => {
  const key = randomBytes(32);
  const small = JSON.parse(B.encryptBoard(key, { a: 1 }));
  const full = JSON.parse(B.encryptBoard(key, fixtureBoard(NOW)));
  assert.equal(small.ct.length, full.ct.length, 'same size whatever the board holds');
  assert.equal(Buffer.from(full.ct, 'base64').length, B.BOARD_BYTES + 16);
  assert.deepEqual(JSON.parse(B.decrypt(key, B.encryptBoard(key, { a: 1 }))), { a: 1 });
  assert.throws(() => B.encryptBoard(key, { big: 'x'.repeat(B.BOARD_BYTES) }), /over the 16384-byte pad/);
});

test('a near-empty rate window pauses 60 s', async () => {
  const slept = [];
  const client = B.makeClient({
    key: 'k', minIntervalMs: 0, log: () => {}, sleep: async (ms) => { slept.push(ms); },
    fetchImpl: async () => new Response('{"data":[]}', { status: 200, headers: { 'x-ratelimit-remaining': '42' } }),
  });
  await client.get('/orders?x=1');
  assert.deepEqual(slept, [60_000]);
});

test('page staleness: over 45 minutes is stale; a later UTC day hides today', async () => {
  const html = await readFile(new URL('../site/index.html', import.meta.url), 'utf8');
  const code = html.split('// pure:staleness begin')[1].split('// pure:staleness end')[0];
  const staleness = new Function(`${code}; return staleness;`)();
  const board = { generatedAt: '2026-12-22T15:00:00.000Z', basisDay: day0('2026-12-22') };
  assert.deepEqual(staleness(board, utc('2026-12-22T15:44:00Z')), { stale: false, newDay: false });
  assert.deepEqual(staleness(board, utc('2026-12-22T15:46:00Z')), { stale: true, newDay: false });
  assert.deepEqual(staleness({ generatedAt: '2026-12-22T23:58:00.000Z', basisDay: day0('2026-12-22') }, utc('2026-12-23T00:05:00Z')), { stale: false, newDay: true });
  assert.deepEqual(staleness({ generatedAt: 'nonsense', basisDay: day0('2026-12-22') }, utc('2026-12-22T15:00:00Z')).stale, true, 'an unreadable time counts as stale');
});

// MARK: - Fix round 2

test('a short history page is never stored: next stays there and the next run refetches it', async () => {
  const { opts, read } = await setup();
  const store = fakeStore();
  const pageOf = (c) => new URLSearchParams(c.split('?')[1]).get('page[number]');
  let short = true;
  const base = fakeFetch(store);
  const calls = [];
  // History page 2 comes back with 10 rows while lastPage says 5.
  const shortFetch = async (href, init) => {
    const url = new URL(href);
    calls.push(url.pathname + url.search);
    if (short && url.pathname === '/v1/orders' && url.searchParams.get('page[number]') === '2') {
      const full = await (await base.fetchImpl(href, init)).json();
      return new Response(JSON.stringify({ ...full, data: full.data.slice(0, 10) }), { status: 200 });
    }
    return base.fetchImpl(href, init);
  };
  assert.equal(await B.run(opts(shortFetch)), 1);
  const saved = JSON.parse(await read('state.enc'));
  assert.equal(saved.history.orders.next, 2, 'page 2 not stored');
  assert.equal(Object.keys(saved.history.orders.events).length, 99, 'only page 1 (one refunded row dropped)');

  short = false;
  calls.length = 0;
  assert.equal(await B.run(opts(shortFetch, NOW + 10 * 60_000)), 0);
  assert.deepEqual(calls.filter((c) => c.startsWith('/v1/orders')).map(pageOf).slice(0, 3), ['1', '2', '3'], "today's page 1, then history from page 2");
  const board = JSON.parse(await read('site/data.enc'));
  const after = JSON.parse(await read('state.enc'));
  assert.equal(Object.values(after.ledger).reduce((s, cents) => s + cents, board.today.todayCents), 400 * 1000 + 4000);
});

test('a resumed history walk fetches the windows instead of reusing it', async () => {
  const { opts } = await setup();
  const store = fakeStore();
  let failing = true;
  const flaky = fakeFetch(store, { fail: (url) => (failing && url.pathname === '/v1/orders' && url.searchParams.get('page[number]') === '3' ? 500 : 0) });
  assert.equal(await B.run(opts(flaky.fetchImpl)), 1);
  failing = false;
  const resumed = fakeFetch(store);
  assert.equal(await B.run(opts(resumed.fetchImpl, NOW + 10 * 60_000)), 0);
  const orderCalls = resumed.calls.filter((c) => c.startsWith('/v1/orders'));
  assert.equal(orderCalls.length, 1 + 3 + 1, 'today, history pages 3-5, then the 62-day window');

  const { opts: opts2 } = await setup();
  const fresh = fakeFetch(fakeStore());
  assert.equal(await B.run(opts2(fresh.fetchImpl)), 0);
  assert.equal(fresh.calls.filter((c) => c.startsWith('/v1/orders')).length, 1 + 5, 'a walk started this run is reused: no window fetch');
});

test('state.enc is padded to whole MiB, and unpadded state still loads', async () => {
  const key = randomBytes(32);
  const small = B.encryptState(key, B.emptyState());
  const bigger = B.encryptState(key, { ...B.emptyState(), ledger: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, i])) });
  assert.equal(small.length, bigger.length, 'same file length');
  assert.equal(Buffer.from(JSON.parse(small).ct, 'base64').length, B.STATE_BLOCK + 16);
  assert.deepEqual(JSON.parse(B.decrypt(key, small)), B.emptyState());

  const { root, key: k2, opts } = await setup();
  const legacy = { ...B.emptyState(), blockedUntil: NOW + 3_600_000 };
  await writeFile(path.join(root, 'state.enc'), B.encrypt(k2, JSON.stringify(legacy)));
  const calls = fakeFetch(fakeStore());
  assert.equal(await B.run(opts(calls.fetchImpl)), 3, 'the unpadded file was read (its block applied)');
  assert.equal(calls.calls.length, 0);
});

test('records use completed store days, full months, first threshold dates and half-open paid access', () => {
  const first = day0('2026-02-01');
  const now = day0('2026-03-02');
  const ledger = Object.fromEntries(Array.from({length: 28}, (_, i) => [B.dayKey(first + i * DAY), 10_000]));
  ledger['2026-03-01'] = 400_000;
  ledger['2026-03-02'] = 5_000_000;
  const rows = [
    {id:'1',createdAt:first,endsAt:first+DAY,status:'expired'},
    {id:'2',createdAt:first+DAY,endsAt:now+DAY,status:'cancelled'},
    {id:'3',createdAt:first+3*DAY,endsAt:null,status:'active'},
  ];
  const r = B.milestones(ledger,[...rows,rows[0]],now);
  assert.deepEqual(r.bestMonth,{day:first,value:280_000});
  assert.equal(r.bestDays[0].value,400_000);
  assert.deepEqual(r.peak,{day:first+3*DAY,value:2});
  assert.equal(r.accessNow,2);
  assert.deepEqual(r.revenueMarks.at(-1),{day:first+9*DAY,value:100_000});
  assert.equal(r.starts[0].value,1);
  delete ledger['2026-02-02'];
  assert.equal(B.milestones(ledger,rows,now).bestMonth,null);
  rows[0].endsAt=null;
  assert.equal(B.milestones(ledger,rows,now).peak,null);
});

test('annual plan fractions are retained through portfolio summation', () => {
  const rows = Array.from({length: 3}, (_, i) => row(String(i), 'active', {priceId: 10}));
  const prices = { 10: { unitPrice: 2500, intervalUnit: 'year', intervalQuantity: 1 } };
  assert.equal(B.calculateMRR(rows, prices), 625);
  assert.equal(B.calculateMRR(rows, prices, 12), 7500);
});
test('reject incomplete or cross-store subscription histories', async () => {
  const body = {data:[], meta:{page:{lastPage:1,total:1}}};
  await assert.rejects(B.fetchSubscriptions(pagesClient([body])), /incomplete/);
  body.data.push({id:'9', attributes:{status:'active', store_id:1}});
  await assert.rejects(B.fetchSubscriptions(pagesClient([body])), /scope/);
});

test('paid Lifetime variants, plan intervals and past due are independent of recurring revenue', async () => {
  const {opts, read, key, root} = await setup();
  const store = fakeStore();
  const life = (id, at, product_id, extra = {}) => order(id, at, {
    store_id: 140224, first_order_item: {product_id, quantity: 1}, ...extra,
  });
  store.orders.push(
    life('old', NOW-100*DAY, 1034410), life('old', NOW-100*DAY, 1034410),
    life('flash', NOW-15*DAY, 1300197, {first_order_item: {product_id: 1300197, quantity: 2}}),
    life('free', NOW-DAY, 1300197, {total_usd:0}),
    life('unrelated', NOW-DAY, 644832), life('refund', NOW-DAY, 1300197, {status:'refunded'}),
    life('comped', NOW-DAY, 1034410, {test_mode:true}),
  );
  assert.equal(await B.run(opts(fakeFetch(store).fetchImpl)),0);
  const board = JSON.parse(await read('site/data.enc'));
  assert.deepEqual(board.planMix, {annual:1,monthly:3,other:0,lifetime:3,lifetimeCents:2000,
    total:7,lifetime30d:2,lifetime30dCents:1000,bestLifetimeDay:{day:B.dayStart(NOW-15*DAY),value:2}});
  assert.equal(board.atRisk.pastDue,1);
  assert.equal(board.mrr.mrrCents,5500);
  assert.equal(board.arr.arrCents,66000);
  assert.equal(board.subscribers.count,4);
  assert.equal(board.renewalsDue.totalCount,2);
  assert.equal(board.planMix.total,board.subscribers.count+board.planMix.lifetime);
  const state = JSON.parse(await read('state.enc'));
  delete state.lifetime;
  await writeFile(path.join(root,'state.enc'), B.encryptState(key,state));
  assert.equal(await B.run(opts(fakeFetch(store).fetchImpl,NOW+60000)),0);
  assert.deepEqual(JSON.parse(await read('site/data.enc')).planMix,board.planMix);
  store.orders.push(life('today', NOW+90000, 1034410));
  const fast=fakeFetch(store);
  assert.equal(await B.run(opts(fast.fetchImpl,NOW+120000)),0);
  assert.equal(fast.calls.length,2);
  assert.equal(JSON.parse(await read('site/data.enc')).planMix.lifetime,4);
  for (const item of store.orders) if (['old','today'].includes(item.id)) item.attributes.status='refunded';
  assert.equal(await B.run(opts(fakeFetch(store).fetchImpl,NOW+180000)),0);
  assert.equal(JSON.parse(await read('site/data.enc')).planMix.lifetime,3);
  assert.equal(await B.run(opts(fakeFetch(store).fetchImpl,NOW+DAY+120000)),0);
  assert.equal(JSON.parse(await read('site/data.enc')).planMix.lifetime,2);
});

// Tokscript board: fetches Lemon Squeezy for store 140224, builds the same board the
// Apple TV shows (LemonOSTV, a port of TVBoardMath.swift, TVBoardModel.swift,
// TVExtrasLoader.swift and the tvOS parts of PhoneStatsLoader.swift), encrypts it with
// AES-256-GCM and writes site/data.enc. Node 20 built-ins only.
//
//   LS_KEY=... DATA_KEY=<base64, 32 bytes> node fetch/board.mjs
//
// Rules carried over from the TV:
// - Days are UTC days. Revenue = paid orders + paid subscription invoices that are not
//   the initial one (those are already orders). Money is cents.
// - A number that was not fetched is never written as 0. Every part is saved only when
//   its fetch fully succeeded (a malformed response throws); if any due fetch fails the
//   run exits non-zero and site/data.enc is not written, so the last deployment stays
//   live. A 429 or a back-off wait exits 0 with `published=false` for the workflow.
// - Logs carry part names, "ok", endpoint paths and HTTP statuses only: no counts, no
//   response bodies (the repo and its Actions logs are public).
// - Live rows require a live status and a unique id.
// - No customer name or email is ever kept: every response is reduced to the fields
//   below the moment it is parsed.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STORE_ID = '140224';
const API = 'https://api.lemonsqueezy.com/v1';
const DAY = 86_400_000;
const MIN = 60_000;

export const LIVE_STATUSES = new Set(['active', 'on_trial', 'past_due', 'paused']);
export const STAYED_LABELS = ['Under 1 mo', '1-2 mo', '3-5 mo', '6-11 mo', '12+ mo'];
/** Latest cancelled rows shown (each costs one invoice call, once). */
export const SHOWN_CANCEL_ROWS = 5;

const DETAILS_MAX_AGE = 10 * MIN;
const HISTORY_DAYS = 62;
const SALES_WINDOW = 48 * 3_600_000;

// MARK: - UTC days

export const dayStart = (t) => Math.floor(t / DAY) * DAY;
export const dayKey = (t) => new Date(dayStart(t)).toISOString().slice(0, 10);
export const keyDay = (key) => Date.parse(key + 'T00:00:00Z');
export function monthStart(t) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
export function daysInMonth(t) {
  const d = new Date(t);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
}
const dayOfMonth = (t) => new Date(t).getUTCDate();
/** Swift's `.rounded()`: half away from zero. */
const round = (x) => Math.sign(x) * Math.round(Math.abs(x));

/** Lemon Squeezy ISO 8601 time to ms, or null. */
export function parseDate(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// MARK: - Pure maths (TVBoardMath.swift)

/** Sum of `daily` over the UTC days from...through (both inclusive); null when any day is missing. */
export function sum(daily, from, through) {
  let total = 0;
  for (let d = dayStart(from); d <= dayStart(through); d += DAY) {
    const cents = daily[dayKey(d)];
    if (cents == null) return null;
    total += cents;
  }
  return total;
}

/** One row per id, first occurrence kept. When supplied, check the row's own status first. */
export function dedupe(rows, allowed) {
  const seen = new Set();
  const kept = [];
  for (const row of rows) {
    if (allowed && !allowed.has(row.status)) continue;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    kept.push(row);
  }
  return kept;
}

const priceOf = (row, prices) => (row.priceId == null ? null : prices[String(row.priceId)] ?? null);

/** Past due from the status; otherwise Annual / Monthly from the price's interval; else Other. */
export function planSplit(rows, prices) {
  const split = { annual: 0, monthly: 0, pastDue: 0, other: 0 };
  for (const row of rows) {
    if (row.status === 'past_due') { split.pastDue += 1; continue; }
    const unit = priceOf(row, prices)?.intervalUnit;
    if (unit === 'year') split.annual += 1;
    else if (unit === 'month') split.monthly += 1;
    else split.other += 1;
  }
  split.total = split.annual + split.monthly + split.pastDue + split.other;
  return split;
}

// Membership count by billing interval. Payment status is an independent
// dimension: a late monthly payment is still a monthly plan.
export function planMix(live, prices, orders, now) {
  if (!orders) return null;
  const mix = { annual: 0, monthly: 0, other: 0, lifetime: 0, lifetimeCents: 0,
    lifetime30d: 0, lifetime30dCents: 0, bestLifetimeDay: null };
  for (const row of live) {
    const unit = priceOf(row, prices)?.intervalUnit;
    if (unit === 'year') mix.annual++;
    else if (unit === 'month') mix.monthly++;
    else mix.other++;
  }
  const byDay = new Map();
  const today = dayStart(now);
  for (const [at, cents, quantity] of Object.values(orders)) {
    mix.lifetime += quantity;
    mix.lifetimeCents += cents;
    if (at >= today - 30 * DAY) {
      mix.lifetime30d += quantity;
      mix.lifetime30dCents += cents;
    }
    const day = dayStart(at);
    if (day < today) byDay.set(day, (byDay.get(day) ?? 0) + quantity);
  }
  for (const [day, value] of byDay) {
    const best = mix.bestLifetimeDay;
    if (!best || value > best.value || (value === best.value && day < best.day)) mix.bestLifetimeDay = { day, value };
  }
  mix.total = live.length + mix.lifetime;
  return mix;
}

// Replace the observed date range so refunds disappear and repeated refreshes
// cannot double-count a purchase. Only the encrypted state contains order IDs.
function replaceLifetime(state, rows, from, now) {
  const prior = Object.entries(state.lifetime?.orders ?? {}).filter(([, [at]]) => at < from);
  const orders = Object.fromEntries(prior);
  for (const row of rows) {
    if (row.lifetime) orders[row.id] = [row.at, row.cents, row.lifetime];
  }
  state.lifetime = { fullAt: from === 0 ? now : state.lifetime?.fullAt, orders };
}

export function planLabel(row, prices) {
  switch (priceOf(row, prices)?.intervalUnit) {
    case 'year': return 'Annual';
    case 'month': return 'Monthly';
    case 'week': return 'Weekly';
    case 'day': return 'Daily';
    default: return row.planHint ?? 'Other';
  }
}

/** LemonModels.swift `PlanLabel.make`. */
export function planHint(productName, variantName) {
  const combined = [variantName, productName].filter((s) => s != null).join(' ').toLowerCase();
  if (combined.includes('lifetime')) return 'Lifetime';
  if (combined.includes('annual') || combined.includes('year')) return 'Annual';
  if (combined.includes('month')) return 'Monthly';
  if (combined.includes('week')) return 'Weekly';
  return variantName ?? productName ?? 'Purchase';
}

/**
 * Active rows renewing on each of `days` UTC days from today (renewals still ahead of
 * `now`), with the money from the cached price times the quantity; expectedCents is null
 * for a day with an unpriced row.
 */
export function renewalsDue(rows, prices, now, days = 30) {
  const todayStart = dayStart(now);
  const end = todayStart + days * DAY;
  const counts = new Array(days).fill(0);
  const cents = new Array(days).fill(0);
  const unpriced = new Array(days).fill(false);
  for (const row of rows) {
    if (row.status !== 'active') continue;
    const at = row.renewsAt;
    if (at == null || at < now || at >= end) continue;
    const index = Math.round((dayStart(at) - todayStart) / DAY);
    if (index < 0 || index >= days) continue;
    counts[index] += 1;
    const price = priceOf(row, prices);
    if (price) cents[index] += price.unitPrice * (row.quantity ?? 1);
    else unpriced[index] = true;
  }
  return counts.map((count, i) => ({ day: todayStart + i * DAY, count, expectedCents: unpriced[i] ? null : cents[i] }));
}

export function atRisk(live, cancelled, now) {
  const in7 = now + 7 * DAY;
  const in30 = now + 30 * DAY;
  const endsWithin = (limit) => cancelled.filter((r) => r.endsAt != null && r.endsAt >= now && r.endsAt <= limit).length;
  return {
    pastDue: live.filter((r) => r.status === 'past_due').length,
    trialsEnding7d: live.filter((r) => r.status === 'on_trial' && r.trialEndsAt != null && r.trialEndsAt >= now && r.trialEndsAt <= in7).length,
    ending7d: endsWithin(in7),
    ending30d: endsWithin(in30),
  };
}

/** Everyone who left: cancelled (still in paid time) and expired, one per id, cancelled first. */
export function leavers(cancelled, expired) {
  const seen = new Set();
  return [...cancelled, ...expired].filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
}

/** "Paid under 1 month" (bucket 0) and "Paid 2 months or less" (buckets 0 and 1); null when nobody left. */
export function paidShares(buckets) {
  const total = buckets.reduce((a, b) => a + b, 0);
  if (total <= 0 || buckets.length < 2) return null;
  const share = (count) => ({ count, percent: round((count / total) * 100) });
  return { underOneMonth: share(buckets[0]), twoMonthsOrLess: share(buckets[0] + buckets[1]) };
}

export const monthsStayed = (days) => Math.floor(Math.max(0, days) / 30);

export function stayedBucket(days) {
  const m = monthsStayed(days);
  if (m === 0) return 0;
  if (m <= 2) return 1;
  if (m <= 5) return 2;
  if (m <= 11) return 3;
  return 4;
}

export function stayedBuckets(stayedDays) {
  const buckets = new Array(STAYED_LABELS.length).fill(0);
  for (const d of stayedDays) buckets[stayedBucket(d)] += 1;
  return buckets;
}

/** Signup to the end of paid time (`ends_at`), else `updated_at`; null without a signup date. */
export function stayedDays(row, now) {
  if (row.createdAt == null) return null;
  const end = row.endsAt ?? row.updatedAt ?? now;
  return Math.floor(Math.max(0, end - row.createdAt) / DAY);
}

export const arr = (mrrCents) => mrrCents * 12;

/** v10's forecast on complete UTC days only: month to date / complete days x days in month. */
export function forecast(daily, now) {
  const todayStart = dayStart(now);
  const completeDays = dayOfMonth(todayStart) - 1;
  if (completeDays <= 0) return null;
  const total = sum(daily, monthStart(todayStart), todayStart - DAY);
  if (total == null) return null;
  return round((total / completeDays) * daysInMonth(todayStart));
}

export const yesterday = (daily, now) => daily[dayKey(dayStart(now) - DAY)] ?? null;

/** The highest of the 30 complete UTC days before today; null when any is missing. */
export function bestDay(daily, now, days = 30) {
  const todayStart = dayStart(now);
  let best = null;
  for (let offset = 1; offset <= days; offset++) {
    const day = todayStart - offset * DAY;
    const cents = daily[dayKey(day)];
    if (cents == null) return null;
    if (best == null || cents > best.cents) best = { day, cents };
  }
  return best;
}

/** Average by weekday over the last weeks x 7 complete UTC days, index 0 = Sunday. */
export function weekdayAverages(daily, now, weeks = 8) {
  const todayStart = dayStart(now);
  const sums = new Array(7).fill(0);
  for (let offset = 1; offset <= weeks * 7; offset++) {
    const day = todayStart - offset * DAY;
    const cents = daily[dayKey(day)];
    if (cents == null) return null;
    sums[new Date(day).getUTCDay()] += cents;
  }
  return sums.map((s) => round(s / weeks));
}

/** Running totals: this month from the 1st through today (or yesterday when today is unknown), and all of last month. */
export function monthRunningTotals(daily, now) {
  const todayStart = dayStart(now);
  const thisStart = monthStart(todayStart);
  const t = new Date(thisStart);
  const lastStart = Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 1);
  const running = (start, count) => {
    let total = 0;
    const out = [];
    for (let i = 0; i < count; i++) {
      const cents = daily[dayKey(start + i * DAY)];
      if (cents == null) return null;
      total += cents;
      out.push(total);
    }
    return out;
  };
  const dom = dayOfMonth(todayStart);
  const thisCount = daily[dayKey(todayStart)] == null ? dom - 1 : dom;
  const thisMonth = running(thisStart, thisCount);
  const lastMonth = running(lastStart, daysInMonth(lastStart));
  if (!thisMonth || !lastMonth) return null;
  return { thisMonth, lastMonth };
}

/** The last 7 complete UTC days (oldest first), each against the same weekday a week before. */
export function last7Rows(daily, now) {
  const todayStart = dayStart(now);
  const rows = [];
  for (let offset = 7; offset >= 1; offset--) {
    const day = todayStart - offset * DAY;
    const cents = daily[dayKey(day)];
    const before = daily[dayKey(day - 7 * DAY)];
    if (cents == null || before == null) return null;
    rows.push({ day, cents, weekBeforeCents: before });
  }
  return rows;
}

export function percentChange(current, prior) {
  if (current == null || prior == null || prior === 0) return null;
  return ((current - prior) / prior) * 100;
}

/** This year: Jan 1 through yesterday from the ledger, plus today so far. */
export function yearToDate(ledger, todayCents, now) {
  const todayStart = dayStart(now);
  const jan1 = Date.UTC(new Date(todayStart).getUTCFullYear(), 0, 1);
  if (todayStart === jan1) return todayCents;
  const past = sum(ledger, jan1, todayStart - DAY);
  return past == null ? null : past + todayCents;
}

/** Same weekday last year: 364 days back, the whole day. */
export const sameWeekdayLastYear = (ledger, now) => ledger[dayKey(dayStart(now) - 364 * DAY)] ?? null;

/** This year's figure one year earlier, the last day prorated by the elapsed fraction of today. */
export function yearToDatePrior(ledger, now) {
  const todayStart = dayStart(now);
  const timeOfDay = now - todayStart;
  const d = new Date(todayStart);
  const y = d.getUTCFullYear() - 1;
  const m = d.getUTCMonth();
  const sameDay = Date.UTC(y, m, Math.min(d.getUTCDate(), daysInMonth(Date.UTC(y, m, 1))));
  const sameDayCents = ledger[dayKey(sameDay)];
  if (sameDayCents == null) return null;
  const jan1 = Date.UTC(y, 0, 1);
  const partial = round((sameDayCents * timeOfDay) / DAY);
  if (sameDay <= jan1) return partial;
  const before = sum(ledger, jan1, sameDay - DAY);
  return before == null ? null : before + partial;
}

/** Normalize first, then round once across the portfolio to avoid losing fractions of annual prices. */
export function calculateMRR(rows, prices, periods = 1) {
  let total = 0;
  for (const row of rows) {
    const price = priceOf(row, prices);
    if (!price) continue;
    const qty = price.intervalQuantity ?? 1;
    let months;
    switch (price.intervalUnit) {
      case 'month': months = qty; break;
      case 'year': months = qty * 12; break;
      case 'week': months = (qty * 7) / 30.417; break;
      case 'day': months = qty / 30.417; break;
      default: months = 1;
    }
    total += (price.unitPrice * (row.quantity ?? 1)) / months;
  }
  return Math.round(total * periods);
}

// MARK: - Windows (PhoneStatsLoader.loadWindows + tvApplyingPriors)

/** Per UTC day, every day from `from` through the day before `todayStart`, 0 when no sale. */
export function completedDays(events, from, todayStart) {
  const per = {};
  for (const e of events) per[dayKey(e.at)] = (per[dayKey(e.at)] ?? 0) + e.cents;
  const days = {};
  for (let d = dayStart(from); d < todayStart; d += DAY) days[dayKey(d)] = per[dayKey(d)] ?? 0;
  return days;
}

/**
 * The 62-day window's figures at `now`: 30-day split, month to date, and the priors at the
 * same UTC time of day (`StoreDataManager.applyPriors`), every window [from, to).
 */
export function computeWindows(orders, invoices, now) {
  const todayStart = dayStart(now);
  const timeOfDay = now - todayStart;
  const historyStart = todayStart - (HISTORY_DAYS - 1) * DAY;
  const since30 = todayStart - 30 * DAY;
  const mStart = monthStart(todayStart);
  const sumFrom = (list, from) => list.reduce((s, e) => (e.at >= from ? s + e.cents : s), 0);
  const sumRange = (list, from, to) => list.reduce((s, e) => (e.at >= from && e.at < to ? s + e.cents : s), 0);

  const newOrders30dCents = sumFrom(orders, since30);
  const renewals30dCents = sumFrom(invoices, since30);

  const last7From = todayStart - 13 * DAY;
  const last7To = now - 7 * DAY;

  const m = new Date(mStart);
  const lastMonthStart = Date.UTC(m.getUTCFullYear(), m.getUTCMonth() - 1, 1);
  const lastMonthSameDay = lastMonthStart + (Math.min(dayOfMonth(todayStart), daysInMonth(lastMonthStart)) - 1) * DAY;
  const mtdPriorTo = lastMonthSameDay + timeOfDay;

  const prior30From = since30 - 31 * DAY;
  const prior30To = now - 31 * DAY;

  return {
    at: now,
    todayOrdersCents: sumFrom(orders, todayStart),
    todayRenewalsCents: sumFrom(invoices, todayStart),
    newOrders30dCents,
    renewals30dCents,
    thirtyDayCents: newOrders30dCents + renewals30dCents,
    monthToDateCents: sumFrom(orders, mStart) + sumFrom(invoices, mStart),
    last7PriorCents: sumRange(orders, last7From, last7To) + sumRange(invoices, last7From, last7To),
    monthToDatePriorCents: sumRange(orders, lastMonthStart, mtdPriorTo) + sumRange(invoices, lastMonthStart, mtdPriorTo),
    newOrders30dPriorCents: sumRange(orders, prior30From, prior30To),
    renewals30dPriorCents: sumRange(invoices, prior30From, prior30To),
    days: completedDays([...orders, ...invoices], historyStart, todayStart),
  };
}

// MARK: - Last sale and sales in 3 h (TVExtrasLoader merge)

const saleEvents = (orders, invoices) => [
  ...orders.map((o) => ({ key: 'o:' + o.id, at: o.at })),
  ...invoices.map((i) => ({ key: 'i:' + i.id, at: i.at })),
];

/** Adds events (same key replaces), drops anything older than 48 h, extends the covered span when it overlaps. */
export function mergeSales(sales, events, coveredFrom, through) {
  const byKey = new Map(sales.events.map((e) => [e.key, e]));
  for (const e of events) byKey.set(e.key, e);
  const cutoff = through - SALES_WINDOW;
  sales.events = [...byKey.values()].filter((e) => e.at >= cutoff).sort((a, b) => a.at - b.at);
  if (sales.coveredFrom != null && sales.coveredThrough != null && coveredFrom <= sales.coveredThrough) {
    sales.coveredFrom = Math.min(sales.coveredFrom, coveredFrom);
    sales.coveredThrough = Math.max(sales.coveredThrough, through);
  } else {
    sales.coveredFrom = coveredFrom;
    sales.coveredThrough = through;
  }
}

// MARK: - State

export function emptyState() {
  return {
    v: 1,
    blockedUntil: null,
    ledger: {},        // complete UTC days: dayKey -> cents
    ledgerThrough: null,
    lifetime: null,    // encrypted order ID -> [time, paid cents, units] and last complete scan
    prices: {},        // priceId -> { unitPrice, intervalUnit, intervalQuantity }
    paidCentsById: {}, // cancelled subscription id -> paid invoices summed
    today: null,       // { at, cents }
    windows: null,     // computeWindows() minus days
    subs: null,        // { at, live, mrrCents, subscribers, arrCents }
    cancelled: null,   // { at, rows }
    expired: null,     // { at, rows }
    sales: { events: [], coveredFrom: null, coveredThrough: null, lastWindowSaleAt: null },
    history: null,     // full history in progress: { orders|invoices: { next, done, events: id -> [at, cents] } }
    failures: null,    // { count, retryAt } after non-429 failures; cleared by a published run
  };
}

/** Wait after the nth failure in a row: 10, 20, 40, then 60 minutes. */
export const backoffMinutes = (count) => Math.min(60, 10 * 2 ** Math.max(0, count - 1));

/** Due when never fetched, older than maxAge, or from an earlier UTC day (PhoneStatsLoader.due). */
const isStale = (at, maxAge, now) => at == null || now - at >= maxAge || dayStart(at) < dayStart(now);

// MARK: - Encryption (AES-256-GCM, random 12-byte IV)

export function decodeKey(text) {
  if (!text) return null;
  const key = Buffer.from(text.trim().replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return key.length === 32 ? key : null;
}

export function encrypt(key, plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), ct: ct.toString('base64') });
}

export const BOARD_BYTES = 16_384;

/** The board padded with spaces to a fixed 16 KB, so the file size does not reveal activity. */
export function encryptBoard(key, board) {
  const json = JSON.stringify(board);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > BOARD_BYTES) throw new Error(`board is ${bytes} bytes, over the ${BOARD_BYTES}-byte pad`);
  return encrypt(key, json + ' '.repeat(BOARD_BYTES - bytes));
}

export const STATE_BLOCK = 1_048_576;

/** The state padded with spaces to the next whole MiB, so its size does not track activity. Loading takes padded and unpadded files alike. */
export function encryptState(key, state) {
  const json = JSON.stringify(state);
  const bytes = Buffer.byteLength(json, 'utf8');
  const padded = Math.max(1, Math.ceil(bytes / STATE_BLOCK)) * STATE_BLOCK;
  return encrypt(key, json + ' '.repeat(padded - bytes));
}

export function decrypt(key, text) {
  const box = JSON.parse(text);
  const iv = Buffer.from(box.iv, 'base64');
  const data = Buffer.from(box.ct, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
}

async function writeAtomic(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await writeFile(tmp, text);
  await rename(tmp, file);
}

// MARK: - API client

const RATE_FLOOR = 100;

/** The endpoint path only: no query, ids replaced, so logs carry no values. */
export const pathLabel = (pathAndQuery) => pathAndQuery.split('?')[0].replace(/\/\d+$/, '/:id');

/** A response Lemon Squeezy should never send; the part fails rather than becoming 0. */
const malformed = (label, what) => new Error(`${label}: malformed response (${what})`);

export class RateLimited extends Error {
  constructor(retryAfter) {
    super(`rate limited (429, Retry-After ${retryAfter ?? 'none'})`);
    this.retryAfter = retryAfter;
  }
}

/**
 * Sequential requests, one send per `minIntervalMs` (1,510 ms: at most 40 in any 60 s),
 * 3 tries per page with 1 s / 2 s backoff. A 429 stops at once (no retry); a 401 too.
 * Logs the path only, never the key, query values or a response body.
 */
export function makeClient({ key, fetchImpl, sleep, minIntervalMs, log }) {
  let lastSend = -Infinity;
  let count = 0;
  async function send(url) {
    const wait = lastSend + minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastSend = Date.now();
    count += 1;
    return fetchImpl(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/vnd.api+json' },
      signal: AbortSignal.timeout(60_000),
    });
  }
  async function get(pathAndQuery) {
    const label = pathLabel(pathAndQuery);
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let res;
      try {
        res = await send(API + pathAndQuery);
      } catch (e) {
        lastError = new Error(`${label}: network error`);
      }
      if (res) {
        if (res.status === 429) {
          const header = res.headers.get('retry-after');
          const seconds = header != null && /^\s*\d+(\.\d+)?\s*$/.test(header) ? Number(header) : null;
          throw new RateLimited(seconds);
        }
        if (res.status === 401) throw new Error(`${label}: HTTP 401`);
        if (res.ok) {
          // Other users of the same key (the Mac and TV apps) share Lemon Squeezy's
          // per-minute limit: when fewer than 100 calls are left, wait out the window.
          const remaining = Number(res.headers.get('x-ratelimit-remaining'));
          if (res.headers.get('x-ratelimit-remaining') != null && Number.isFinite(remaining) && remaining < RATE_FLOOR) {
            await sleep(60_000);
          }
          try {
            return await res.json();
          } catch {
            lastError = new Error(`${label}: HTTP ${res.status}, unreadable body`);
          }
        } else {
          lastError = new Error(`${label}: HTTP ${res.status}`);
        }
      }
      log(`  ${label} attempt ${attempt} failed: ${lastError.message}`);
      if (attempt < 3) await sleep(attempt * 1000);
    }
    throw lastError;
  }
  return { get, get count() { return count; } };
}

// MARK: - Fetches (each reduces rows to what the board needs; names and emails dropped here)

/** USD cents of a paid order or invoice; a missing amount fails the part (never 0). */
function money(a, label) {
  if (!Number.isInteger(a.total_usd)) throw malformed(label, 'no total_usd');
  return a.total_usd;
}

/** The phone widget's All time figure comes directly from this store. */
export async function fetchAllTimeCents(client) {
  const { data } = await client.get(`/stores/${STORE_ID}`) ?? {};
  if (data?.id !== STORE_ID) throw malformed('/stores/:id', 'unexpected store id');
  const cents = data.attributes?.total_revenue;
  if (!Number.isSafeInteger(cents)) throw malformed('/stores/:id', 'invalid total_revenue');
  return cents;
}

/** `body.data` as an array, or a throw. */
function listOf(body, label) {
  if (!body || !Array.isArray(body.data)) throw malformed(label, 'data is not a list');
  if (lastPageOf(body) == null) throw malformed(label, 'no meta.page.lastPage');
  return body.data;
}

const lastPageOf = (body) => {
  const last = body.meta && body.meta.page ? body.meta.page.lastPage : null;
  return Number.isInteger(last) ? last : null;
};

/**
 * True when paging is over after `page`: only at `meta.page.lastPage` (listOf requires it);
 * a short page before it throws.
 */
function pagingDone(body, page, length, label) {
  if (page >= lastPageOf(body)) return true;
  if (length < 100) throw malformed(label, 'short page before the last');
  return false;
}

/**
 * Pages of a list sorted -createdAt, from `startPage` until an item older than `since` or
 * the end. `keep` filters; `slim` maps a resource to the stored shape. `onPage(rows, page)`
 * runs after each page (the full history saves its progress there).
 */
async function pagesSince(client, query, since, keep, slim, { startPage = 1, onPage = null } = {}) {
  const label = pathLabel(query);
  const out = [];
  const seen = new Set();
  for (let page = startPage; ; page++) {
    const body = await client.get(`${query}&page[number]=${page}`);
    const data = listOf(body, label);
    let reachedSince = false;
    const rows = [];
    for (const r of data) {
      const a = r && r.attributes;
      if (!a || r.id == null) throw malformed(label, 'row without id or attributes');
      const at = parseDate(a.created_at);
      if (at == null) throw malformed(label, 'row without created_at');
      if (typeof a.status !== 'string') throw malformed(label, 'row without status');
      if (at < since) { reachedSince = true; continue; }
      if (keep(a) && !seen.has(String(r.id))) {
        seen.add(String(r.id));
        rows.push(slim(r, at, label));
      }
    }
    // Decided (and a short page thrown) before onPage, so a bad page is never stored.
    const done = reachedSince || pagingDone(body, page, data.length, label);
    out.push(...rows);
    if (onPage) await onPage(rows, page);
    if (done) return out;
  }
}

const ORDERS_QUERY = `/orders?filter[store_id]=${STORE_ID}&page[size]=100&sort=-createdAt`;
const INVOICES_QUERY = `/subscription-invoices?filter[store_id]=${STORE_ID}&filter[status]=paid&page[size]=100&sort=-createdAt`;
const slimSale = (r, at, label) => ({ id: String(r.id), at, cents: money(r.attributes, label) });

export function fetchPaidOrders(client, since, opts) {
  return pagesSince(client, ORDERS_QUERY, since, (a) => a.status === 'paid', (r, at, label) => {
    const sale = slimSale(r, at, label);
    const a = r.attributes;
    const item = a.first_order_item;
    if (a.store_id != null && String(a.store_id) !== STORE_ID) throw malformed(label, 'unexpected store');
    // Only the two verified one-time Tokscript products, never an unrelated bundle.
    if (item && ['1034410', '1300197'].includes(String(item.product_id))
        && !a.test_mode && !item.test_mode && !a.refunded && sale.cents > 0) {
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw malformed(label, 'invalid lifetime quantity');
      sale.lifetime = item.quantity;
    }
    return sale;
  }, opts);
}

/** Paid, non-initial invoices (filter[status]=paid also returns charged-back ones, so the status is checked too). */
export function fetchRenewalInvoices(client, since, opts) {
  return pagesSince(client, INVOICES_QUERY, since, (a) => a.status === 'paid' && a.billing_reason !== 'initial', slimSale, opts);
}

/** The only mapping from a subscription resource: no name, email or card. */
export function subRow(r) {
  const a = r.attributes;
  const item = a.first_subscription_item || {};
  const orNull = (x) => (x === undefined ? null : x);
  return {
    id: String(r.id),
    status: a.status,
    priceId: orNull(item.price_id),
    quantity: orNull(item.quantity),
    renewsAt: parseDate(a.renews_at),
    endsAt: parseDate(a.ends_at),
    trialEndsAt: parseDate(a.trial_ends_at),
    createdAt: parseDate(a.created_at),
    updatedAt: parseDate(a.updated_at),
    planHint: planHint(orNull(a.product_name), orNull(a.variant_name)),
  };
}

/** Every subscription under one status filter, all pages. */
export async function fetchSubscriptions(client, status) {
  const suffix = status ? `&filter[status]=${status}` : '&sort=createdAt';
  const query = `/subscriptions?filter[store_id]=${STORE_ID}${suffix}&page[size]=100`;
  const label = pathLabel(query);
  const rows = [];
  let expected;
  for (let page = 1; ; page++) {
    const body = await client.get(`${query}&page[number]=${page}`);
    if (!status && page === 1) expected = body?.meta?.page?.total;
    const data = listOf(body, label);
    for (const r of data) {
      if (!r || r.id == null || !r.attributes || typeof r.attributes.status !== 'string') throw malformed(label, 'row without id or status');
      if (!status && (String(r.attributes.store_id) !== STORE_ID || r.attributes.test_mode)) throw malformed(label, 'unexpected subscription scope');
      rows.push(subRow(r));
    }
    if (pagingDone(body, page, data.length, label)) {
      if (!status && (!Number.isSafeInteger(expected) || dedupe(rows).length < expected)) throw malformed(label, 'incomplete subscription history');
      return rows;
    }
  }
}

export async function fetchPrice(client, id) {
  const body = await client.get(`/prices/${id}`);
  const a = body && body.data && body.data.attributes;
  if (!a || !Number.isInteger(a.unit_price)) throw malformed('/prices/:id', 'no unit price');
  return { unitPrice: a.unit_price, intervalUnit: a.renewal_interval_unit || null, intervalQuantity: a.renewal_interval_quantity || null };
}

/** Every paid invoice of one subscription (initial included), summed. */
export async function fetchPaidCents(client, subscriptionId) {
  const query = `/subscription-invoices?filter[subscription_id]=${subscriptionId}&filter[status]=paid&page[size]=100`;
  const label = pathLabel(query);
  let cents = 0;
  for (let page = 1; ; page++) {
    const body = await client.get(`${query}&page[number]=${page}`);
    const data = listOf(body, label);
    for (const r of data) {
      if (!r || !r.attributes) throw malformed(label, 'row without attributes');
      if (r.attributes.status === 'paid') cents += money(r.attributes, label);
    }
    if (pagingDone(body, page, data.length, label)) return cents;
  }
}

/** A cancelled row whose paid time has ended is a leaver now: moved to expired until the weekly read confirms it. */
export function retireEnded(cancelled, expired, now) {
  const ended = cancelled.rows.filter((r) => r.endsAt != null && r.endsAt <= now);
  if (!ended.length) return;
  cancelled.rows = cancelled.rows.filter((r) => !(r.endsAt != null && r.endsAt <= now));
  const ids = new Set(expired.rows.map((r) => r.id));
  for (const r of ended) if (!ids.has(r.id)) expired.rows.push({ ...r, status: 'expired' });
}


export const latestCancelled = (rows) =>
  [...rows].sort((a, b) => (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity)).slice(0, SHOWN_CANCEL_ROWS);

// MARK: - Refresh

/**
 * Fetches what is due and saves each part into `state` only once it fully succeeded.
 * Throws on the first failed fetch (the caller then publishes nothing).
 */
export async function refresh(state, client, now, log, persist = async () => {}, progress = {}) {
  const todayStart = dayStart(now);
  const historyStart = todayStart - (HISTORY_DAYS - 1) * DAY;

  // Today: every run.
  progress.part = 'today';
  const todayOrders = await fetchPaidOrders(client, todayStart);
  const todayInvoices = await fetchRenewalInvoices(client, todayStart);
  const ordersCents = todayOrders.reduce((s, e) => s + e.cents, 0);
  const renewalsCents = todayInvoices.reduce((s, e) => s + e.cents, 0);
  state.today = { at: now, cents: ordersCents + renewalsCents };
  mergeSales(state.sales, saleEvents(todayOrders, todayInvoices), todayStart, now);

  // Full history on the first run, or when the ledger no longer joins the 62-day window.
  // Every page is saved into the state as it arrives, so a failed page resumes there next run.
  progress.part = 'history';
  let windowEvents = null;
  let forceWindows = false;
  const ledgerJoins = state.ledgerThrough != null && keyDay(state.ledgerThrough) >= historyStart - DAY;
  if (!ledgerJoins) {
    // Window events are reused only from a walk that started in this run; a resumed walk
    // holds days fetched in earlier runs, so the windows are fetched fresh then.
    if (state.history && !state.history.hasPlans) state.history = null;
    const startedHere = !state.history;
    if (!state.history) state.history = { hasPlans: true, orders: { next: 1, done: false, events: {} }, invoices: { next: 1, done: false, events: {} } };
    const parts = [['orders', fetchPaidOrders], ['invoices', fetchRenewalInvoices]];
    for (const [name, fetcher] of parts) {
      const part = state.history[name];
      if (part.done) continue;
      await fetcher(client, 0, {
        startPage: part.next,
        onPage: async (rows, page) => {
          for (const e of rows) part.events[e.id] = [e.at, e.cents, e.lifetime ?? 0];
          part.next = page + 1;
          await persist();
        },
      });
      part.done = true;
      await persist();
    }
    const events = (part) => Object.entries(part.events).map(([id, [at, cents, lifetime]]) => ({ id, at, cents, lifetime }));
    const orders = events(state.history.orders);
    const invoices = events(state.history.invoices);
    replaceLifetime(state, orders, 0, now);
    const all = [...orders, ...invoices];
    const first = all.reduce((min, e) => Math.min(min, e.at), todayStart);
    state.ledger = completedDays(all, first, todayStart);
    state.ledgerThrough = dayKey(todayStart - DAY);
    state.history = null;
    if (startedHere) windowEvents = { orders: orders.filter((e) => e.at >= historyStart), invoices: invoices.filter((e) => e.at >= historyStart) };
    else forceWindows = true;
  }

  // The 62-day window: every 10 minutes (or reused from this run's history).
  progress.part = 'windows';
  // Backfill existing installations once. Recheck old refunds daily using the
  // same orders walk as the regular window, without repeating invoice history.
  const fullOrders = !state.lifetime?.fullAt || now - state.lifetime.fullAt >= DAY;
  if (fullOrders || windowEvents || forceWindows || state.windows?.todayOrdersCents == null || state.windows.todayRenewalsCents == null
      || state.windows.allTimeCents == null || isStale(state.windows.at, DETAILS_MAX_AGE, now)) {
    if (!windowEvents) {
      const orders = await fetchPaidOrders(client, fullOrders ? 0 : historyStart);
      replaceLifetime(state, orders, fullOrders ? 0 : historyStart, now);
      windowEvents = { orders: orders.filter(e => e.at >= historyStart), invoices: await fetchRenewalInvoices(client, historyStart) };
    }
    const { days, ...windows } = computeWindows(windowEvents.orders, windowEvents.invoices, now);
    windows.allTimeCents = await fetchAllTimeCents(client);
    // Every completed day of the window overwrites the ledger (late refunds are corrected).
    Object.assign(state.ledger, days);
    state.ledgerThrough = dayKey(todayStart - DAY);
    state.windows = windows;
    const all = saleEvents(windowEvents.orders, windowEvents.invoices);
    state.sales.lastWindowSaleAt = all.reduce((max, e) => (max == null || e.at > max ? e.at : max), null);
    mergeSales(state.sales, all.filter((e) => e.at >= now - SALES_WINDOW), now - SALES_WINDOW, now);
  }

  // Replace today's contribution even on a cheap refresh. Keep the full window's
  // timestamp so frequent Today requests cannot postpone the next details fetch.
  replaceLifetime(state, todayOrders, todayStart, now);
  const w = state.windows;
  const orderDelta = ordersCents - w.todayOrdersCents;
  const renewalDelta = renewalsCents - w.todayRenewalsCents;
  w.newOrders30dCents += orderDelta;
  w.renewals30dCents += renewalDelta;
  w.thirtyDayCents = w.newOrders30dCents + w.renewals30dCents;
  w.monthToDateCents += orderDelta + renewalDelta;
  w.todayOrdersCents = ordersCents;
  w.todayRenewalsCents = renewalsCents;

  // One complete store scan for current status and historical terms. Status
  // filters overlap and can even return expired subscriptions as past due.
  progress.part = 'subscriptions';
  if (state.subs?.arrCents == null || isStale(state.subs.at, DETAILS_MAX_AGE, now)) {
    const all = dedupe(await fetchSubscriptions(client));
    const live = all.filter(r => LIVE_STATUSES.has(r.status) && (r.endsAt == null || r.endsAt > now));
    if (live.some(r => r.priceId == null)) throw malformed('/subscriptions', 'missing live price');
    const priceIds = new Set(live.map(r => r.priceId));
    for (const id of priceIds) if (!state.prices[String(id)]) state.prices[id] = await fetchPrice(client, id);
    state.subs = {
      at: now, live, mrrCents: calculateMRR(live, state.prices), arrCents: calculateMRR(live, state.prices, 12),
      subscribers: live.length,
    };
    state.cancelled = { at: now, rows: all.filter(r => r.status === 'cancelled') };
    state.expired = { at: now, rows: all.filter(r => r.status === 'expired') };
    // Unpaid and suspended rows without a known access end cannot establish coverage.
    state.otherStarts = all.filter(r => !LIVE_STATUSES.has(r.status) && !['cancelled','expired'].includes(r.status))
      .map(r => ({ id: r.id, status: r.status, createdAt: r.createdAt, endsAt: r.endsAt }));
  }

  // Retire cancellations as soon as the paid term ends, even on a sales-only refresh.
  retireEnded(state.cancelled, state.expired, now);

  // Paid amounts for the shown cancelled rows, once each.
  progress.part = 'paid amounts';
  for (const row of latestCancelled(state.cancelled.rows)) {
    if (state.paidCentsById[row.id] == null) state.paidCentsById[row.id] = await fetchPaidCents(client, row.id);
  }
}


// Revenue days are the store's accounting dates. Only completed days can set
// sales records. Never infer a zero for an unobserved day or an incomplete month.
export function milestones(ledger, subscriptions, now) {
  const today = dayStart(now);
  const days = Object.entries(ledger).map(([key, value]) => ({ day: keyDay(key), value }))
    .filter(r => r.day < today).sort((a, b) => a.day - b.day);
  const months = new Map();
  const revenueMarks = [];
  const goals = [1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 150_000, 200_000, 250_000, 500_000, 1_000_000];
  let amount = 0, contiguous = true;
  for (const [i, r] of days.entries()) {
    if (!Number.isSafeInteger(r.value) || (i > 0 && r.day !== days[i - 1].day + DAY)) contiguous = false;
    const key = monthStart(r.day);
    const month = months.get(key) ?? { day: key, value: 0, size: 0 };
    if (Number.isSafeInteger(r.value)) { month.size++; month.value += r.value; }
    months.set(key, month);
    if (contiguous) {
      amount += r.value;
      while (goals.length && amount >= goals[0] * 100) revenueMarks.push({ day: r.day, value: goals.shift() * 100 });
    }
  }
  const closed = [...months.values()].filter(m => m.size === daysInMonth(m.day))
    .map(({ day, value }) => ({ day, value }));
  const ranked = list => [...list].sort((a, b) => b.value - a.value || a.day - b.day).slice(0, 5);
  // Sweep [created_at, ends_at) ranges. This counts subscriptions with access,
  // including cancellations through their paid-through date. A status today
  // cannot tell us the auto-renewal state on a past date.
  const events = new Map(), starts = new Map();
  const change = (t, n) => events.set(t, (events.get(t) ?? 0) + n);
  let complete = true;
  for (const r of dedupe(subscriptions)) {
    if (r.createdAt == null || (r.endsAt == null && ['expired', 'cancelled'].includes(r.status))) {
      complete = false;
      continue;
    }
    if (r.createdAt > now) continue;
    const d = dayStart(r.createdAt);
    if (d < today) starts.set(d, (starts.get(d) ?? 0) + 1);
    if (!LIVE_STATUSES.has(r.status) && r.endsAt == null) continue;
    if (r.endsAt != null && r.endsAt <= r.createdAt) continue;
    change(r.createdAt, 1);
    if (r.endsAt != null && r.endsAt <= now) change(r.endsAt, -1);
  }
  let count = 0, peak = null;
  for (const [at, delta] of [...events].sort(([a], [b]) => a - b)) {
    count += delta;
    if (count > (peak?.value ?? 0)) peak = { day: dayStart(at), value: count };
  }
  return {
    since: days[0]?.day ?? null, bestMonth: ranked(closed)[0] ?? null,
    months: closed.slice(-12), bestDays: ranked(days.filter(r => Number.isSafeInteger(r.value))),
    peak: complete ? peak : null, accessNow: complete ? count : null,
    starts: complete ? ranked([...starts].map(([day, value]) => ({ day, value }))) : [],
    revenueMarks: revenueMarks.slice(-5).reverse(),
  };
}

// MARK: - Board (TVBoardBuilder.build)

/** The board the page draws: TVBoard's sixteen cards, money in cents, days and times in ms. */
export function buildBoard(state, now) {
  const todayStart = dayStart(now);
  const { ledger, prices, windows: w, subs, cancelled, expired, sales } = state;
  const todayCents = state.today.cents;
  const daily = { ...ledger, [dayKey(todayStart)]: todayCents };
  const monthToDate = monthStart(w.at) === monthStart(now) ? w.monthToDateCents : null;

  const lastSaleAt = sales.events.length ? Math.max(...sales.events.map((e) => e.at)) : sales.lastWindowSaleAt;
  const covered3h = sales.coveredFrom != null && sales.coveredFrom <= now - 3 * 3_600_000
    && sales.coveredThrough != null && now - sales.coveredThrough < 15 * MIN;
  const salesLast3h = covered3h ? sales.events.filter((e) => e.at >= now - 3 * 3_600_000 && e.at <= now).length : null;

  const ytd = yearToDate(ledger, todayCents, now);
  const running = monthRunningTotals(daily, now);
  const renewalDays = renewalsDue(subs.live, prices, now);
  const risk = atRisk(subs.live, cancelled.rows, now);
  const buckets = stayedBuckets(leavers(cancelled.rows, expired.rows).map((r) => stayedDays(r, now)).filter((d) => d != null));
  const shares = paidShares(buckets);
  const weekday = weekdayAverages(daily, now);
  const last7 = last7Rows(daily, now);

  return {
    v: 1,
    generatedAt: new Date(now).toISOString(),
    basisDay: todayStart,
    records: milestones(ledger, [...subs.live, ...cancelled.rows, ...expired.rows, ...(state.otherStarts ?? [])], now),
    today: { todayCents, lastSaleAt: lastSaleAt ?? null, salesLast3h },
    mrr: { mrrCents: subs.mrrCents, source: 'subscriptions' },
    arr: { arrCents: subs.arrCents ?? arr(subs.mrrCents) },
    forecast: monthToDate == null ? null : { forecastCents: forecast(daily, now), monthToDateCents: monthToDate },
    subscribers: { count: subs.subscribers },
    thisYear: ytd == null ? null : { ytdCents: ytd, priorCents: yearToDatePrior(ledger, now) },
    revenue30: {
      bars: Array.from({ length: 31 }, (_, i) => {
        const day = todayStart + (i - 30) * DAY;
        return { day, cents: daily[dayKey(day)] ?? null };
      }),
      thirtyDayCents: w.thirtyDayCents,
      todayCents,
      last7Cents: sum(daily, todayStart - 6 * DAY, todayStart),
      last7PriorCents: w.last7PriorCents,
      monthToDateCents: monthToDate,
      monthToDatePriorCents: monthToDate == null ? null : w.monthToDatePriorCents,
      bestDay: bestDay(daily, now),
    },
    monthVsLast: running == null ? null : { ...running, daysInThisMonth: daysInMonth(todayStart) },
    planSplit: planSplit(subs.live, prices), // Legacy clients still expect status buckets.
    planMix: planMix(subs.live, prices, state.lifetime?.orders, now),
    renewalsDue: {
      days: renewalDays,
      totalCount: renewalDays.reduce((s, d) => s + d.count, 0),
      totalExpectedCents: renewalDays.some((d) => d.expectedCents == null) ? null : renewalDays.reduce((s, d) => s + d.expectedCents, 0),
    },
    breakdown: {
      newOrders30dCents: w.newOrders30dCents,
      newOrders30dPriorCents: w.newOrders30dPriorCents,
      renewals30dCents: w.renewals30dCents,
      renewals30dPriorCents: w.renewals30dPriorCents,
      yesterdayCents: yesterday(daily, now),
      sameDayLastYearCents: sameWeekdayLastYear(ledger, now),
      allTimeCents: w.allTimeCents,
    },
    atRisk: risk,
    cancellations: {
      inPaidTime: cancelled.rows.length,
      rows: latestCancelled(cancelled.rows).map((r) => ({
        plan: planLabel(r, prices),
        stayedDays: stayedDays(r, now),
        updatedAt: r.updatedAt,
        paidCents: state.paidCentsById[r.id] ?? null,
      })),
      stayedBuckets: buckets,
      stayedLabels: STAYED_LABELS,
      paidUnderOneMonth: shares?.underOneMonth ?? null,
      paidTwoMonthsOrLess: shares?.twoMonthsOrLess ?? null,
    },
    weekday: weekday == null ? null : { averages: weekday },
    last7: last7 == null ? null : { rows: last7 },
    renewals7: { days: renewalDays.slice(0, 7) },
    parts: {
      todayAt: state.today.at, windowsAt: w.at, subsAt: subs.at, cancelledAt: cancelled.at, expiredAt: expired.at,
    },
  };
}

// MARK: - Run

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One scheduled run. Returns: 0 published, 1 failed, 2 rate-limited (429), 3 still inside
 * an earlier 429 block, 4 still backing off after failures (2 to 4 send nothing new and
 * publish nothing). Only 0 writes site/data.enc. The state file is written on every path,
 * so a 429 block, the back-off and history pages already fetched persist.
 */
export async function run({
  env = process.env, fetchImpl = globalThis.fetch, now = Date.now(), sleep = realSleep,
  minIntervalMs = 1510, root = ROOT, log = console.log,
} = {}) {
  const lsKey = (env.LS_KEY || '').trim();
  const dataKey = decodeKey(env.DATA_KEY);
  if (!lsKey) { log('LS_KEY is not set'); return 1; }
  if (!dataKey) { log('DATA_KEY must be base64 of 32 bytes'); return 1; }
  const statePath = path.join(root, 'state.enc');
  const dataPath = path.join(root, 'site', 'data.enc');

  let state = emptyState();
  try {
    const loaded = JSON.parse(decrypt(dataKey, await readFile(statePath, 'utf8')));
    if (loaded && loaded.v === 1) state = { ...emptyState(), ...loaded };
  } catch (e) {
    // No state or a new DATA_KEY: a full first fetch.
  }
  const saveState = () => writeAtomic(statePath, encryptState(dataKey, state));

  if (state.blockedUntil != null && state.blockedUntil > now) {
    log('nothing published');
    return 3;
  }
  state.blockedUntil = null;
  if (state.failures && state.failures.retryAt > now) {
    log('nothing published');
    return 4;
  }

  const client = makeClient({ key: lsKey, fetchImpl, sleep, minIntervalMs, log });
  const progress = {};
  try {
    await refresh(state, client, now, log, saveState, progress);
  } catch (e) {
    if (e instanceof RateLimited) {
      // Retry-After honoured (at least 60 s, at most 2 h, the TV's rule), across runs.
      const seconds = Math.min(Math.max(60, e.retryAfter == null ? 60 : e.retryAfter), 7200);
      state.blockedUntil = Date.now() + seconds * 1000;
      log('nothing published');
      await saveState();
      return 2;
    }
    const count = (state.failures ? state.failures.count : 0) + 1;
    // A minute of slack so the next run on the 10-minute schedule is not missed by seconds.
    state.failures = { count, retryAt: now + backoffMinutes(count) * MIN - MIN };
    log(`failed in ${progress.part}: ${e.message}; nothing published; next try in ${backoffMinutes(count)} min`);
    await saveState();
    return 1;
  }

  const board = buildBoard(state, now);
  await writeAtomic(dataPath, encryptBoard(dataKey, board));
  state.failures = null;
  await saveState();
  log('published ok');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const code = await run();
  // The workflow deploys only when this run published; 429 and back-off end green.
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `published=${code === 0}\n`);
  process.exitCode = code === 1 ? 1 : 0;
}

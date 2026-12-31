// Writes site/data.fixture.enc from invented numbers (none of them are the store's) with a
// throwaway key, and prints the key and a local link. Never touches Lemon Squeezy and
// never touches site/data.enc or state.enc.
//
//   node fetch/fixture.mjs                  # a board generated now
//   node fetch/fixture.mjs --age-hours=26   # generated 26 h ago (stale, an earlier UTC day)
//   python3 -m http.server 8765 --directory site
//   open http://localhost:8765/?fixture=1#k=<key>

import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encryptBoard, milestones, paidShares, dayStart, dayKey, monthStart, daysInMonth, STAYED_LABELS } from './board.mjs';

const DAY = 86_400_000;
const MIN = 60_000;

/** An invented daily revenue in cents for the day `i` days before `basis` (deterministic). */
const dailyCents = (i) => Math.round(310 + 85 * Math.sin(i * 1.3) + 45 * Math.cos(i * 0.7) + (i % 7 === 2 ? 60 : 0)) * 100;

export function fixtureBoard(now = Date.now()) {
  const basis = dayStart(now);
  const todayCents = 21_200;
  const daily = { [dayKey(basis)]: todayCents };
  for (let i = 1; i <= 70; i++) daily[dayKey(basis - i * DAY)] = dailyCents(i);
  const at = (t) => daily[dayKey(t)];
  const sumDays = (from, through) => {
    let s = 0;
    for (let t = from; t <= through; t += DAY) s += at(t);
    return s;
  };

  const mStart = monthStart(basis);
  const lastStart = monthStart(mStart - DAY);
  const running = (start, count) => {
    const out = [];
    let total = 0;
    for (let i = 0; i < count; i++) out.push((total += at(start + i * DAY)));
    return out;
  };
  const dom = new Date(basis).getUTCDate();
  const monthToDate = sumDays(mStart, basis);
  const completeDays = dom - 1;
  const thirty = sumDays(basis - 29 * DAY, basis);

  let best = null;
  for (let i = 1; i <= 30; i++) if (!best || at(basis - i * DAY) > best.cents) best = { day: basis - i * DAY, cents: at(basis - i * DAY) };

  const sums = new Array(7).fill(0);
  for (let i = 1; i <= 56; i++) sums[new Date(basis - i * DAY).getUTCDay()] += at(basis - i * DAY);

  const renewalDays = Array.from({ length: 30 }, (_, i) => {
    const count = 6 + ((i * 7) % 17);
    return { day: basis + i * DAY, count, expectedCents: count * 1_150 + (i % 3) * 900 };
  });

  const buckets = [72, 518, 340, 96, 231];
  const shares = paidShares(buckets);

  return {
    v: 1,
    generatedAt: new Date(now).toISOString(),
    records: milestones(daily, [], now),
    basisDay: basis,
    today: { todayCents, lastSaleAt: now - 38 * MIN, salesLast3h: 2 },
    mrr: { mrrCents: 642_050 },
    arr: { arrCents: 642_050 * 12 },
    forecast: completeDays > 0
      ? { forecastCents: Math.round((sumDays(mStart, basis - DAY) / completeDays) * daysInMonth(basis)), monthToDateCents: monthToDate }
      : null,
    subscribers: { count: 1_318 },
    thisYear: { ytdCents: 8_824_000, priorCents: 7_910_000 },
    revenue30: {
      bars: Array.from({ length: 31 }, (_, i) => ({ day: basis + (i - 30) * DAY, cents: at(basis + (i - 30) * DAY) })),
      thirtyDayCents: thirty,
      todayCents,
      last7Cents: sumDays(basis - 6 * DAY, basis),
      last7PriorCents: 236_000,
      monthToDateCents: monthToDate,
      monthToDatePriorCents: Math.round(monthToDate * 0.93),
      bestDay: best,
    },
    monthVsLast: { thisMonth: running(mStart, dom), lastMonth: running(lastStart, daysInMonth(lastStart)), daysInThisMonth: daysInMonth(basis) },
    planMix: { annual: 902, monthly: 416, other: 0, lifetime: 182, total: 1500,
      lifetimeCents: 1255800, lifetime30d: 10, lifetime30dCents: 69000, bestLifetimeDay: { day: basis - 32 * DAY, value: 16 } },
    planSplit: { annual: 902, monthly: 391, pastDue: 25, other: 0, total: 1_318 },
    renewalsDue: {
      days: renewalDays,
      totalCount: renewalDays.reduce((s, d) => s + d.count, 0),
      totalExpectedCents: renewalDays.reduce((s, d) => s + d.expectedCents, 0),
    },
    breakdown: {
      newOrders30dCents: Math.round(thirty * 0.62),
      newOrders30dPriorCents: Math.round(thirty * 0.66),
      renewals30dCents: thirty - Math.round(thirty * 0.62),
      renewals30dPriorCents: Math.round(thirty * 0.31),
      yesterdayCents: at(basis - DAY),
      sameDayLastYearCents: 9_300,
      allTimeCents: 12_480_000,
    },
    atRisk: { pastDue: 25, trialsEnding7d: 4, ending7d: 11, ending30d: 63 },
    cancellations: {
      inPaidTime: 214,
      rows: [
        { plan: 'Monthly', stayedDays: 12, updatedAt: now - 47 * MIN, paidCents: 2_400 },
        { plan: 'Annual', stayedDays: 410, updatedAt: now - 192 * MIN, paidCents: 8_800 },
        { plan: 'Monthly', stayedDays: 64, updatedAt: now - 9 * 60 * MIN, paidCents: 3_600 },
        { plan: 'Monthly', stayedDays: 22, updatedAt: now - 26 * 60 * MIN, paidCents: 1_200 },
        { plan: 'Annual', stayedDays: 800, updatedAt: now - 30 * 60 * MIN, paidCents: 17_600 },
      ],
      stayedBuckets: buckets,
      stayedLabels: STAYED_LABELS,
      paidUnderOneMonth: shares.underOneMonth,
      paidTwoMonthsOrLess: shares.twoMonthsOrLess,
    },
    // Index 0 = Sunday.
    weekday: { averages: sums.map((s) => Math.round(s / 8)) },
    last7: {
      rows: Array.from({ length: 7 }, (_, i) => {
        const day = basis - (7 - i) * DAY;
        return { day, cents: at(day), weekBeforeCents: at(day - 7 * DAY) };
      }),
    },
    renewals7: { days: renewalDays.slice(0, 7) },
    parts: { todayAt: now, windowsAt: now, subsAt: now, cancelledAt: now, expiredAt: now },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const ageArg = process.argv.find((a) => a.startsWith('--age-hours='));
  const ageHours = ageArg ? Number(ageArg.split('=')[1]) : 0;
  const key = randomBytes(32);
  const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'site', 'data.fixture.enc');
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, encryptBoard(key, fixtureBoard(Date.now() - ageHours * 3_600_000)));
  const k = key.toString('base64url');
  console.log(`wrote ${out}`);
  console.log(`throwaway key: ${k}`);
  console.log(`open: http://localhost:8765/?fixture=1#k=${k}`);
}

'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { quotaWindow, quotaProvider } = require('./server');
assert.deepStrictEqual(quotaWindow({ used_percentage: 37, resets_at: 100 }), { usedPercent: 37, remainingPercent: 63, resetAt: 100000, windowMs: null });
assert.strictEqual(quotaWindow({ remaining_percent: 81 }).usedPercent, 19);
const p = quotaProvider('agy', 'agy', { rate_limits: { five_hour: { used_percent: 25 }, weekly: { used: 70 } } }, 1000);
assert.strictEqual(p.five.remainingPercent, 75);
assert.strictEqual(p.weekly.remainingPercent, 30);
const dashboard = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');
assert.doesNotMatch(dashboard, /prewarm/i);
assert.match(dashboard, /time left/);
assert.doesNotMatch(dashboard, /hindsight/i);
console.log('tests passed');
const { balanceTrend } = require('./server');
const D = 86400000, now = 10 * D;
const t = balanceTrend([{ t: 2 * D, v: 100 }, { t: 4 * D, v: 90 }, { t: 6 * D, v: 120 }, { t: 9 * D, v: 105 }], now);
assert.strictEqual(t.startValue, 100); assert.strictEqual(t.spent, 25); assert.strictEqual(t.added, 30);
assert.strictEqual(t.spentPercent, 25); assert.strictEqual(t.since, 3 * D);
assert.strictEqual(balanceTrend([{ t: now, v: 5 }], now).spent, null);
console.log('trend tests passed');
const { quotaTrend, kiloError } = require('./server');
{
  const H = 3600000, now = 100 * H;
  // 80% -> 70% over 2h = 5%/h; 70% left at 5%/h empties in 14h, before a reset 20h away.
  const hist = [{ t: now - 2 * H, five: 80 }, { t: now - H, five: 75 }, { t: now, five: 70 }];
  const q = quotaTrend(hist, 'five', { now, lookbackMs: 2 * H, remaining: 70, resetAt: now + 20 * H });
  assert.strictEqual(q.perHour, 5); assert.strictEqual(q.emptyAt, now + 14 * H); assert.strictEqual(q.beforeReset, true);
  // A refill (rise) restarts the measurement, so the rate covers only the post-refill segment.
  const refill = [{ t: now - 2 * H, five: 10 }, { t: now - H, five: 100 }, { t: now, five: 96 }];
  assert.strictEqual(quotaTrend(refill, 'five', { now, lookbackMs: 2 * H }).perHour, 4);
  assert.strictEqual(quotaTrend([{ t: now, five: 50 }], 'five', { now, lookbackMs: H }).perHour, null);
  assert.match(kiloError({ message: 'Command failed\nYour Kilo login has expired or was revoked.' }), /kilo auth login/);
  console.log('quota trend tests passed');
}

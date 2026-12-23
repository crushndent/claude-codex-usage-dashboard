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
assert.match(dashboard, /data-tab="prewarm">Pre-warm/);
assert.match(dashboard, /time left/);
assert.doesNotMatch(dashboard, /hindsight/i);
console.log('tests passed');
const { balanceTrend } = require('./server');
const D = 86400000, now = 10 * D;
const t = balanceTrend([{ t: 2 * D, v: 100 }, { t: 4 * D, v: 90 }, { t: 6 * D, v: 120 }, { t: 9 * D, v: 105 }], now);
assert.strictEqual(t.startValue, 100); assert.strictEqual(t.spent, 25); assert.strictEqual(t.added, 30);
assert.strictEqual(t.spentPercent, 25); assert.strictEqual(t.since, 3 * D);
assert.strictEqual(balanceTrend([{ t: now, v: 5 }], now).spent, null);
{
  const { cleanBalances } = require('./server');
  const M = 60000, run = (...v) => v.map((x, i) => ({ t: now - (v.length - 1 - i) * M, v: x }));
  // A momentary 0 that returns to the old balance is a bad reading, not spend plus a top-up.
  const g = balanceTrend(run(100, 0, 100, 0, 0, 99), now);
  assert.strictEqual(g.spent, 1); assert.strictEqual(g.added, 0);
  // Running out and topping up by a different amount is real.
  const real = balanceTrend(run(10, 0, 50), now);
  assert.strictEqual(real.spent, 10); assert.strictEqual(real.added, 50);
  assert.strictEqual(balanceTrend(run(1, 0, 1), now).spent, 1);
  // A new 0 is held back until it has lasted 15 minutes.
  assert.strictEqual(cleanBalances(run(100, 0), now).length, 1);
  assert.strictEqual(cleanBalances(run(100, 0), now + 15 * M).length, 2);
}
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

const { claudePrepaidBalance, applyClaudeUsage } = require('./server');
{
  assert.deepStrictEqual(claudePrepaidBalance({ amount: 1521, currency: 'USD', balance: { money: null } }),
    { remaining: 15.21, currency: 'USD', nextExpiresAt: null });
  assert.deepStrictEqual(claudePrepaidBalance({
    amount: 710,
    balance: { money: { amount_minor: 0, currency: 'EUR', exponent: 2 } },
    next_expires_at: '2026-12-31T00:00:00Z',
  }), { remaining: 0, currency: 'EUR', nextExpiresAt: Date.parse('2026-12-31T00:00:00Z') });
  assert.strictEqual(claudePrepaidBalance({ amount: null }), null);
  assert.strictEqual(claudePrepaidBalance({ amount: '' }), null);

  const enabled = {};
  applyClaudeUsage(enabled, { extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 725 } });
  assert.strictEqual(enabled.extraUsage.remaining, 42.75);
  const uncapped = {};
  applyClaudeUsage(uncapped, { extra_usage: { is_enabled: true, monthly_limit: null, used_credits: 725 } });
  assert.strictEqual(uncapped.extraUsage.remaining, null);
  const disabled = {};
  applyClaudeUsage(disabled, { extra_usage: { is_enabled: false, monthly_limit: 5000, used_credits: 725 } });
  assert.strictEqual(disabled.extraUsage.remaining, null);
  assert.match(dashboard, /href="\/hr\/claude\/dashboard"/);
  console.log('Anthropic credit tests passed');
}

async function testPrewarm() {
  const { prewarmScheduler } = require('./prewarm');
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'llm-fuel-test-'));
  const file = path.join(tmp, 'prewarm.json');
  const accounts = () => [
    { key: 'claude-test', tool: 'claude', defaults: { day: null, time: '05:45' } },
    { key: 'codex-test', tool: 'codex', defaults: { day: 1, time: '06:00' } },
  ];
  const local = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute);
  const attempts = [];
  const start = () => prewarmScheduler({ file, accounts, run: async (account) => {
    attempts.push(account.key);
    if (account.tool === 'codex') throw new Error('Provider unavailable');
  } });
  try {
    let scheduler = start();
    assert(scheduler.view().schedules.every(({ enabled }) => !enabled));
    await scheduler.tick(local(7, 5, 45));
    assert.deepStrictEqual(attempts, []);

    const claude = { id: 'claude-test', enabled: true, time: '05:45' };
    const codex = { id: 'codex-test', enabled: true, day: 1, time: '06:00' };
    assert.throws(() => scheduler.update({ ...codex, day: -1 }), RangeError);
    assert.throws(() => scheduler.update({ ...claude, time: '25:00' }), RangeError);
    scheduler.update(claude, local(7, 5, 46));
    await scheduler.tick(local(7, 5, 47));
    assert.deepStrictEqual(attempts, [], 'enabling just after the time does not run a past occurrence');
    scheduler.update(codex, local(7, 5, 50));
    await scheduler.tick(local(7, 6, 5));
    assert.deepStrictEqual(attempts, [], 'a missed occurrence does not run hours or days late');
    const when = local(14, 6, 1);
    await Promise.all([scheduler.tick(when), scheduler.tick(when)]);
    assert.deepStrictEqual(attempts, ['codex-test']);
    scheduler = start();
    await scheduler.tick(local(14, 6, 2));
    assert.deepStrictEqual(attempts, ['codex-test'], 'restart does not repeat a failed request');
    const weekly = scheduler.view(when).schedules[1];
    assert.strictEqual(weekly.nextAt, local(21, 6).getTime());
    assert.strictEqual(weekly.last.message, 'Provider unavailable');

    await scheduler.tick(local(15, 5, 46));
    assert.deepStrictEqual(attempts, ['codex-test', 'claude-test']);
    assert.strictEqual(scheduler.view().schedules[0].last.status, 'succeeded');
    scheduler.update({ ...claude, time: '06:00' }, local(15, 5, 47));
    await scheduler.tick(local(15, 6));
    assert.strictEqual(attempts.length, 2, 'editing a time does not repeat a run already made that day');
    scheduler.update({ ...claude, enabled: false }, local(15, 6, 1));
    await scheduler.tick(local(16, 6));
    assert.strictEqual(attempts.length, 2);
    console.log('pre-warm tests passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

testPrewarm().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { createHash } = require('crypto');
const { prewarmScheduler } = require('./prewarm');

const ROOT = __dirname;
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 8787;
const REFRESH_MS = Math.max(15_000, Number(process.env.REFRESH_MS) || 60_000);
const HOME = os.homedir();
const paths = {
  claude: process.env.CLAUDE_USAGE_CACHE || path.join(HOME, '.claude', 'usage-cache.json'),
  codex: process.env.CODEX_SESSIONS_DIR || path.join(HOME, '.codex', 'sessions'),
  agy: process.env.AGY_USAGE_CACHE || path.join(HOME, '.cache', 'agy', 'usage.json'),
  config: process.env.LLM_DASHBOARD_CONFIG || path.join(ROOT, 'config.json'),
  history: process.env.LLM_FUEL_HISTORY_DIR || path.join(HOME, '.local', 'share', 'llm-fuel'),
};

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function clamp(n) { return Math.max(0, Math.min(100, Number(n))); }
function epoch(value) {
  if (!value) return null;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function quotaWindow(value) {
  if (!value) return null;
  const used = value.used_percentage ?? value.used_percent ?? value.utilization ?? value.used;
  const remaining = value.remaining_percentage ?? value.remaining_percent ?? value.remaining;
  const usedPercent = Number.isFinite(Number(used)) ? clamp(used) :
    Number.isFinite(Number(remaining)) ? clamp(100 - remaining) : null;
  if (usedPercent === null) return null;
  const windowSeconds = Number(value.limit_window_seconds ?? value.window_seconds ?? (value.window_minutes ?? value.windowMinutes) * 60);
  return { usedPercent, remainingPercent: 100 - usedPercent, resetAt: epoch(value.resets_at ?? value.reset_at ?? value.resetAt),
    windowMs: Number.isFinite(windowSeconds) && windowSeconds > 0 ? windowSeconds * 1000 : null };
}
function quotaProvider(id, name, raw, fetchedAt, account = null) {
  const limits = raw?.rate_limits || raw?.rateLimits || raw?.quota || raw || {};
  return {
    id, name, account, kind: 'quota', fetchedAt: epoch(fetchedAt ?? raw?.fetchedAt ?? raw?.updated_at),
    five: quotaWindow(limits.five_hour ?? limits.fiveHour ?? limits.primary ?? limits.primary_window ?? limits.session),
    weekly: quotaWindow(limits.seven_day ?? limits.sevenDay ?? limits.weekly ?? limits.secondary ?? limits.secondary_window),
  };
}
function unavailable(id, name, kind, detail, account = null) { return { id, name, account, kind, status: 'unavailable', detail }; }

function accountId(tool, account, index) { return `${tool}-${String(account || index + 1).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`; }
function quotaAccounts(config, tool) {
  const entries = config?.accounts?.[tool];
  if (Array.isArray(entries) && entries.length) return entries;
  return tool === 'claude' ? [{ cache: paths.claude }] : [{ sessionsDir: paths.codex }];
}

function prewarmAccounts() {
  const config = readJson(paths.config);
  return ['claude', 'codex'].flatMap((tool) => quotaAccounts(config, tool).map((entry, index) => {
    const authFile = tool === 'claude'
      ? entry.credentials || path.join(path.dirname(entry.cache || paths.claude), '.credentials.json')
      : entry.authFile || path.join(path.dirname(entry.sessionsDir || paths.codex), 'auth.json');
    const cliHome = path.resolve(path.dirname(authFile));
    const hash = createHash('sha256').update(path.resolve(authFile)).digest('hex').slice(0, 16);
    const defaultTime = tool === 'claude' ? (index === 1 ? '08:15' : '05:45') : '06:00';
    return { key: `${tool}-${hash}`, tool, label: entry.email || `${tool === 'claude' ? 'Claude' : 'Codex'} ${index + 1}`,
      cliHome, authFile: path.resolve(authFile), defaults: { time: defaultTime, day: tool === 'claude' ? null : 1 } };
  })).filter((entry, index, all) => all.findIndex((account) => account.key === entry.key) === index);
}
const prewarm = prewarmScheduler({ file: path.join(paths.history, 'prewarm.json'), accounts: prewarmAccounts });
function readClaude(cachePath = paths.claude, account = null, index = 0, overageRemaining = null) {
  const raw = readJson(cachePath);
  const id = accountId('claude', account, index);
  const provider = raw ? quotaProvider(id, 'Claude', raw, raw.fetchedAt, account) : unavailable(id, 'Claude', 'quota', `Waiting for ${cachePath}`, account);
  const balance = moneyNumber(overageRemaining);
  if (balance !== null) {
    provider.overageRemaining = balance;
    provider.usageCredits = { remaining: balance, currency: 'USD', source: 'Manually reported' };
    provider.creditBalance = balance;
  }
  return provider;
}

function codexDay(date, sessionsDir = paths.codex) {
  return path.join(sessionsDir, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
}
function readCodex(sessionsDir = paths.codex, account = null, index = 0) {
  let newest = null;
  for (let offset = 0; offset < 14; offset += 1) {
    const dir = codexDay(new Date(Date.now() - offset * 86400000), sessionsDir);
    let files = []; try { files = fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')); } catch { continue; }
    for (const file of files) {
      let text = ''; try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.includes('rate_limits')) continue;
        let event; try { event = JSON.parse(line); } catch { continue; }
        const limits = event?.payload?.rate_limits;
        const at = epoch(event?.timestamp);
        if (limits && at && (!newest || at > newest.at)) newest = { at, limits };
      }
    }
  }
  const id = accountId('codex', account, index);
  return newest ? quotaProvider(id, 'Codex', newest.limits, newest.at, account) : unavailable(id, 'Codex', 'quota', `No rate-limit snapshot in ${sessionsDir}`, account);
}
function readAgyCache(cachePath = paths.agy, id = 'agy', account = null) {
  const raw = readJson(cachePath);
  if (raw?.kind === 'pools' && Array.isArray(raw.pools)) return { ...raw, id };
  return raw ? quotaProvider(id, 'agy', raw, raw.fetchedAt, account) : unavailable(id, 'agy', 'quota', `No snapshot yet. Open Antigravity signed in as ${account || 'this account'} to capture one.`, account);
}
function saveAgyCache(provider, cachePath = paths.agy) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(provider));
  } catch {}
}

function execText(command, args) {
  return new Promise((resolve, reject) => execFile(command, args, { timeout: 4000 }, (error, stdout) => error ? reject(error) : resolve(stdout)));
}
function postLocalJson(port, secure, route, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const lib = secure ? require('https') : require('http');
    const req = lib.request({ hostname: '127.0.0.1', port, path: route, method: 'POST', rejectUnauthorized: false, timeout: 3000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Connect-Protocol-Version': '1' } }, (res) => {
      let text = ''; res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => { if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`)); try { resolve(JSON.parse(text)); } catch (error) { reject(error); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end(payload);
  });
}
function agyPoolName(models) {
  const text = models.map((m) => `${m.label || ''} ${m.modelOrAlias?.model || ''}`.toLowerCase()).join(' ');
  const parts = [];
  if (/gemini.*pro|pro.*gemini/.test(text)) parts.push('Gemini Pro');
  if (/gemini.*flash|flash.*gemini/.test(text)) parts.push('Gemini Flash');
  if (/claude/.test(text)) parts.push('Claude');
  if (/gpt|openai/.test(text)) parts.push('GPT');
  return parts.length ? [...new Set(parts)].join(' · ') : (models[0]?.label || 'Model pool');
}
function parseAgyStatus(data) {
  const status = data?.userStatus || {};
  const models = status.cascadeModelConfigData?.clientModelConfigs || [];
  const grouped = new Map();
  for (const model of models) {
    const quota = model.quotaInfo || model.quota_info;
    if (!quota || !Number.isFinite(Number(quota.remainingFraction ?? quota.remaining_fraction))) continue;
    const remaining = clamp(Number(quota.remainingFraction ?? quota.remaining_fraction) * 100);
    const resetAt = epoch(quota.resetTime ?? quota.reset_time);
    const key = `${remaining}|${resetAt}`;
    if (!grouped.has(key)) grouped.set(key, { remainingPercent: remaining, resetAt, models: [] });
    grouped.get(key).models.push(model);
  }
  const pools = [...grouped.values()].map((pool) => ({ ...pool, name: agyPoolName(pool.models), models: pool.models.map((m) => m.label || m.modelOrAlias?.model).filter(Boolean) }));
  const plan = status.planStatus || {};
  const monthly = Number(plan.planInfo?.monthlyPromptCredits);
  const available = Number(plan.availablePromptCredits);
  return { id: 'agy', name: 'agy', account: status.email || null, kind: 'pools', fetchedAt: Date.now(), source: 'live agy local API', pools,
    promptCredits: Number.isFinite(available) ? { remaining: available, monthly: Number.isFinite(monthly) ? monthly : null } : null,
    aiCredits: (status.userTier?.availableCredits || []).map((credit) => ({ type: credit.creditType, amount: Number(credit.creditAmount) }))
      .filter((credit) => Number.isFinite(credit.amount)) };
}
// Every running agy process (one per account/HOME) answers GetUserStatus with its own email.
async function liveAgyStatuses() {
  let processList = '';
  try { processList = String(await execText('pgrep', ['-x', 'agy'])); } catch {}
  const pids = processList.trim().split(/\s+/).filter(Boolean);
  if (!pids.length) throw new Error('agy is not running');
  const sockets = String(await execText('ss', ['-tlnp']));
  const ports = [];
  for (const line of sockets.split('\n')) {
    if (!pids.some((pid) => line.includes(`pid=${pid}`))) continue;
    const match = line.trim().split(/\s+/)[3]?.match(/:(\d+)$/);
    if (match && !ports.includes(Number(match[1]))) ports.push(Number(match[1]));
  }
  const route = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
  const body = { metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } };
  const found = [];
  for (const port of ports) for (const secure of [true, false]) {
    try { found.push(parseAgyStatus(await postLocalJson(port, secure, route, body))); break; } catch {}
  }
  if (!found.length) throw new Error('no responsive agy quota port');
  return found;
}
async function readAgyAccounts(config) {
  const configured = Array.isArray(config?.accounts?.agy) && config.accounts.agy.length;
  const entries = configured ? config.accounts.agy : [{ cache: paths.agy }];
  let live = [], liveError = null;
  try { live = await liveAgyStatuses(); } catch (error) { liveError = error.message; }
  return entries.map((entry, index) => {
    const id = configured ? accountId('agy', entry.email, index) : 'agy';
    const cachePath = entry.cache || paths.agy;
    const email = entry.email ? entry.email.toLowerCase() : null;
    const match = email ? live.find((p) => (p.account || '').toLowerCase() === email) : live[0];
    if (match) {
      const provider = { ...match, id, account: match.account || entry.email || null };
      saveAgyCache(provider, cachePath);
      return provider;
    }
    const fallback = readAgyCache(cachePath, id, entry.email || null);
    fallback.warning = liveError || `no running agy logged in as ${entry.email}`;
    if (fallback.status !== 'unavailable') fallback.source = 'last live agy snapshot';
    return fallback;
  });
}

function configuredBalance(id, name, config) {
  const value = config?.providers?.[id];
  if (value == null) return null;
  const remaining = moneyNumber(typeof value === 'object' ? value.remaining : value);
  if (remaining === null) return null;
  const isAnthropic = id === 'anthropicApi';
  return { id, name, kind: 'balance', remaining, unit: value.unit || 'USD',
    fetchedAt: isAnthropic ? epoch(value.reportedAt) : Date.now(),
    detail: isAnthropic ? 'Manually reported' : 'configured balance' };
}
function fetchJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = require('https').get(url, { headers, timeout: 8000 }, (res) => {
      let body = ''; res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => { if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`)); try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject);
  });
}
function moneyNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function minorMoney(amount, currency, exponent = 2) {
  const minor = moneyNumber(amount);
  const places = moneyNumber(exponent);
  if (minor === null || !Number.isInteger(places) || places < 0 || places > 6) return null;
  return { remaining: minor / 10 ** places, currency: currency || 'USD' };
}

function claudePrepaidBalance(raw) {
  const money = raw?.balance?.money;
  const balance = minorMoney(money?.amount_minor, money?.currency || raw?.currency, money?.exponent ?? 2)
    || minorMoney(raw?.amount, raw?.currency);
  return balance && { ...balance, nextExpiresAt: epoch(raw.next_expires_at) };
}

async function readClaudePrepaidBalance(headers) {
  const oauthUrl = 'https://api.anthropic.com/api/oauth';
  const profile = await fetchJson(oauthUrl + '/profile', headers);
  const org = profile.organization?.uuid;
  if (typeof org !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(org)) return null;
  return claudePrepaidBalance(await fetchJson(oauthUrl + '/organizations/' + org + '/prepaid/credits', headers));
}

function applyClaudeUsage(provider, raw) {
  const extra = raw.extra_usage;
  const spend = raw.spend;
  const enabled = Boolean(extra?.is_enabled ?? spend?.enabled);
  const currency = extra?.currency || spend?.limit?.currency || spend?.used?.currency || 'USD';
  const places = extra?.decimal_places ?? spend?.limit?.exponent ?? 2;
  const limit = minorMoney(extra?.monthly_limit, currency, places)
    || minorMoney(spend?.limit?.amount_minor, currency, spend?.limit?.exponent ?? places);
  const used = minorMoney(extra?.used_credits, currency, places)
    || minorMoney(spend?.used?.amount_minor, currency, spend?.used?.exponent ?? places);
  const remaining = enabled && limit && used ? Math.max(0, limit.remaining - used.remaining) : null;
  provider.extraUsage = {
    enabled, currency, disabledReason: extra?.disabled_reason || spend?.disabled_reason || null,
    monthlyLimit: limit?.remaining ?? null, used: used?.remaining ?? null, remaining,
  };
  if (remaining !== null) provider.overageRemaining = remaining;

  // Anthropic can include promotional limits under account-specific keys.
  provider.creditPools = Object.entries(raw).flatMap(([key, value]) => {
    const limit = moneyNumber(value?.limit_dollars);
    const used = moneyNumber(value?.used_dollars);
    if (limit === null || limit <= 0) return [];
    const remaining = moneyNumber(value.remaining_dollars) ?? (used === null ? null : limit - used);
    if (remaining === null) return [];
    return [{ key, limit, used, remaining: Math.max(0, remaining), resetAt: epoch(value.resets_at), locked: value.locked_reason || null }];
  });
}

async function readClaudeLive(entry, index) {
  const cachePath = entry.cache || paths.claude;
  const fallback = readClaude(cachePath, entry.email, index, entry.overageRemaining);
  const credentials = entry.credentials || path.join(path.dirname(cachePath), '.credentials.json');
  const token = readJson(credentials)?.claudeAiOauth?.accessToken;
  if (!token) return fallback;

  const headers = {
    Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.206',
  };
  const [usageResult, prepaidResult] = await Promise.allSettled([
    fetchJson('https://api.anthropic.com/api/oauth/usage', headers),
    readClaudePrepaidBalance(headers),
  ]);

  let provider = fallback;
  let quotaBalance = null;
  const raw = usageResult.value;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    provider = quotaProvider(fallback.id, 'Claude', raw, Date.now(), entry.email);
    applyClaudeUsage(provider, raw);
    const balance = raw.spend?.balance;
    quotaBalance = minorMoney(balance?.amount_minor ?? balance, balance?.currency || provider.extraUsage.currency, balance?.exponent ?? 2);
    provider.source = 'live account API';
  } else {
    provider.source = 'local cache fallback';
    provider.warning = `Live account API unavailable: ${usageResult.reason?.message || 'unexpected response'}`;
  }

  const prepaid = prepaidResult.status === 'fulfilled' ? prepaidResult.value : null;
  provider.usageCredits = prepaid || quotaBalance || fallback.usageCredits || null;
  provider.creditBalance = provider.usageCredits?.remaining ?? null;
  return provider;
}
async function readCodexLive(entry, index) {
  const sessionsDir = entry.sessionsDir || paths.codex;
  const fallback = readCodex(sessionsDir, entry.email, index);
  const auth = readJson(entry.authFile || path.join(path.dirname(sessionsDir), 'auth.json'));
  const token = auth?.tokens?.access_token;
  const accountIdHeader = auth?.tokens?.account_id;
  if (!token) return fallback;
  try {
    const headers = { Authorization: `Bearer ${token}` };
    if (accountIdHeader) headers['ChatGPT-Account-Id'] = accountIdHeader;
    const raw = await fetchJson('https://chatgpt.com/backend-api/wham/usage', headers);
    const label = entry.email || raw.email || null;
    const provider = quotaProvider(accountId('codex', label, index), 'Codex', raw.rate_limit, Date.now(), label);
    provider.extraCredits = {
      enabled: Boolean(raw.credits?.has_credits),
      balance: Number.isFinite(Number(raw.credits?.balance)) ? Number(raw.credits.balance) : null,
      limitReached: Boolean(raw.credits?.overage_limit_reached),
    };
    if (provider.extraCredits.balance !== null) provider.overageRemaining = provider.extraCredits.balance;
    provider.source = 'live account API';
    return provider;
  } catch (error) {
    fallback.source = 'local session fallback';
    fallback.warning = `Live account API unavailable: ${error.message}`;
    return fallback;
  }
}
async function readOpenRouter(config) {
  const manual = configuredBalance('openrouter', 'OpenRouter', config);
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return manual || unavailable('openrouter', 'OpenRouter', 'balance', 'Set OPENROUTER_API_KEY or config.json');
  try {
    const data = await fetchJson('https://openrouter.ai/api/v1/credits', { Authorization: `Bearer ${key}` });
    const total = Number(data?.data?.total_credits); const used = Number(data?.data?.total_usage);
    if (!Number.isFinite(total) || !Number.isFinite(used)) throw new Error('unexpected response');
    return { id: 'openrouter', name: 'OpenRouter', kind: 'balance', remaining: Math.max(0, total - used), unit: 'USD', fetchedAt: Date.now() };
  } catch (error) { return manual || unavailable('openrouter', 'OpenRouter', 'balance', `API: ${error.message}`); }
}
function execJson(command, args) {
  return new Promise((resolve, reject) => execFile(command, args, { timeout: 10000, env: process.env }, (error, stdout) => {
    if (error) return reject(error); try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
  }));
}
// Balance history: append-only JSONL per provider ({t, v}), sampled at most every SAMPLE_MS unless the balance changes.
const DAY = 86400000;
const SAMPLE_MS = 15 * 60000;
const HISTORY_KEEP_MS = 90 * DAY;
function historyFile(id) { return path.join(paths.history, `${id}-balance.jsonl`); }
function readHistory(id) {
  let text = ''; try { text = fs.readFileSync(historyFile(id), 'utf8'); } catch { return []; }
  return text.split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((x) => x && Number.isFinite(x.t) && Number.isFinite(x.v)).sort((a, b) => a.t - b.t);
}
function recordBalance(id, value, at = Date.now()) {
  if (!Number.isFinite(value)) return;
  const history = readHistory(id);
  const last = history[history.length - 1];
  if (last && Math.abs(last.v - value) < 1e-6 && at - last.t < SAMPLE_MS) return;
  try {
    fs.mkdirSync(paths.history, { recursive: true });
    const keep = history.filter((x) => x.t >= at - HISTORY_KEEP_MS);
    if (keep.length < history.length) fs.writeFileSync(historyFile(id), keep.map((x) => JSON.stringify(x)).join('\n') + '\n');
    fs.appendFileSync(historyFile(id), JSON.stringify({ t: at, v: value }) + '\n');
  } catch {}
}
// `kilo profile` sometimes reports 0 for a minute and then the real balance again. Counting that as spend plus a
// top-up inflates the trend by the whole balance, so drop zero runs that return to the previous balance, and hold
// back a new zero until it has lasted ZERO_CONFIRM_MS. A balance that really runs out is kept.
const ZERO_CONFIRM_MS = 15 * 60000;
const ZERO_TOLERANCE = 2;
function cleanBalances(history, now = Date.now()) {
  const out = [];
  for (let i = 0; i < history.length; i += 1) {
    if (history[i].v !== 0) { out.push(history[i]); continue; }
    let end = i; while (end < history.length && history[end].v === 0) end += 1;
    const prev = out[out.length - 1]; const next = history[end];
    const glitch = prev && prev.v > ZERO_TOLERANCE
      && (next ? Math.abs(next.v - prev.v) <= ZERO_TOLERANCE : now - history[i].t < ZERO_CONFIRM_MS);
    if (!glitch) out.push(...history.slice(i, end));
    i = end - 1;
  }
  return out;
}
// Spend = sum of balance drops, so a top-up inside the window does not hide usage.
function balanceTrend(rawHistory, now = Date.now(), windowMs = 7 * DAY) {
  const history = cleanBalances(rawHistory, now);
  const start = now - windowMs;
  const before = history.filter((x) => x.t < start).pop();
  const inside = history.filter((x) => x.t >= start);
  const points = before ? [before, ...inside] : inside;
  if (points.length < 2) return { windowMs, since: points[0]?.t ?? null, points: points.map((x) => [x.t, x.v]), spent: null };
  let spent = 0, added = 0;
  for (let i = 1; i < points.length; i += 1) {
    const delta = points[i].v - points[i - 1].v;
    if (delta < 0) spent -= delta; else added += delta;
  }
  const startValue = points[0].v;
  const since = Math.max(points[0].t, before ? start : points[0].t);
  const coveredMs = now - since;
  const perDay = coveredMs >= 3600000 ? spent / (coveredMs / DAY) : null; // too noisy to extrapolate under an hour
  const latest = points[points.length - 1].v;
  return { windowMs, since, coveredMs, startValue, latest, spent, added,
    spentPercent: startValue > 0 ? spent / startValue * 100 : null, perDay,
    daysLeft: perDay > 0 ? latest / perDay : null, points: points.map((x) => [x.t, x.v]) };
}
function kiloError(error) {
  const text = `${error?.stderr || ''} ${error?.message || ''}`;
  if (/expired or was revoked|invalid token|401/i.test(text)) return 'Kilo login expired or was revoked. Run `kilo auth login` to sign in again.';
  if (error?.code === 'ENOENT') return 'kilo CLI not found; set KILO_BIN';
  if (error?.killed) return 'kilo profile timed out';
  return `kilo profile failed: ${text.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop().slice(0, 160)}`;
}
async function readKilo(config) {
  const manual = configuredBalance('kilo', 'Kilo Code', config);
  try {
    const raw = await execJson(process.env.KILO_BIN || 'kilo', ['profile', '--json']);
    const remaining = Number(raw.balance ?? raw.credits ?? raw.remaining ?? raw.data?.balance);
    if (!Number.isFinite(remaining)) throw new Error('balance missing from profile');
    recordBalance('kilo', remaining);
    const history = readHistory('kilo'); const good = cleanBalances(history).pop();
    const unconfirmed = remaining === 0 && good && good.v !== 0;
    return { id: 'kilo', name: 'Kilo Code', kind: 'balance', remaining: unconfirmed ? good.v : remaining, unit: raw.currency || 'USD',
      fetchedAt: unconfirmed ? good.t : Date.now(), ...(unconfirmed && { detail: 'last balance; Kilo just reported $0, rechecking' }),
      trend: balanceTrend(history) };
  } catch (error) {
    if (manual) return manual;
    const reason = kiloError(error);
    // Keep the last recorded balance on screen, clearly marked stale, instead of a blank card.
    const history = cleanBalances(readHistory('kilo')); const last = history[history.length - 1];
    if (!last) return unavailable('kilo', 'Kilo Code', 'balance', reason);
    return { id: 'kilo', name: 'Kilo Code', kind: 'balance', remaining: last.v, unit: 'USD', fetchedAt: last.t, detail: 'last recorded balance',
      warning: reason, trend: balanceTrend(history, last.t) };
  }
}
// Quota history: JSONL per account ({t, five, weekly, fiveReset, weeklyReset}) of remaining percentages.
const QUOTA_MIN_GAP_MS = 60000;
function quotaFile(id) { return path.join(paths.history, `${id}-quota.jsonl`); }
function readQuotaHistory(id) {
  let text = ''; try { text = fs.readFileSync(quotaFile(id), 'utf8'); } catch { return []; }
  return text.split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((x) => x && Number.isFinite(x.t)).sort((a, b) => a.t - b.t);
}
function recordQuota(provider, at = provider.fetchedAt || Date.now()) {
  if (provider.kind !== 'quota' || provider.status === 'unavailable' || (!provider.five && !provider.weekly)) return;
  const row = { t: at, five: provider.five?.remainingPercent ?? null, weekly: provider.weekly?.remainingPercent ?? null,
    fiveReset: provider.five?.resetAt ?? null, weeklyReset: provider.weekly?.resetAt ?? null };
  const history = readQuotaHistory(provider.id);
  const last = history[history.length - 1];
  if (last && at <= last.t) return;
  const same = last && last.five === row.five && last.weekly === row.weekly;
  if (last && (at - last.t < QUOTA_MIN_GAP_MS || (same && at - last.t < SAMPLE_MS))) return;
  try {
    fs.mkdirSync(paths.history, { recursive: true });
    const keep = history.filter((x) => x.t >= at - HISTORY_KEEP_MS);
    if (keep.length < history.length) fs.writeFileSync(quotaFile(provider.id), keep.map((x) => JSON.stringify(x)).join('\n') + '\n');
    fs.appendFileSync(quotaFile(provider.id), JSON.stringify(row) + '\n');
  } catch {}
}
// Rate of decline in remaining-% per hour over the lookback, measured only since the last refill (a rise of >2 points).
function quotaTrend(history, key, { now = Date.now(), lookbackMs, remaining = null, resetAt = null, chartMs = lookbackMs } = {}) {
  const pts = history.filter((x) => Number.isFinite(x[key]) && x.t >= now - Math.max(lookbackMs, chartMs) && x.t <= now).map((x) => [x.t, x[key]]);
  const chart = pts.filter((p) => p[0] >= now - chartMs);
  let start = 0;
  for (let i = 1; i < pts.length; i += 1) if (pts[i][1] > pts[i - 1][1] + 2) start = i;
  const segment = pts.slice(start).filter((p) => p[0] >= now - lookbackMs);
  const out = { lookbackMs, points: chart, perHour: null, spanMs: 0, emptyAt: null, beforeReset: null };
  if (segment.length < 2) return out;
  const first = segment[0], last = segment[segment.length - 1];
  out.spanMs = last[0] - first[0];
  if (out.spanMs < 15 * 60000) return out; // too noisy under 15 minutes
  out.perHour = Math.max(0, (first[1] - last[1]) / (out.spanMs / 3600000));
  const left = Number.isFinite(remaining) ? remaining : last[1];
  if (out.perHour > 0) {
    out.emptyAt = now + left / out.perHour * 3600000;
    if (resetAt) out.beforeReset = out.emptyAt < resetAt;
  }
  return out;
}
const QUOTA_LOOKBACK = { five: 2 * 3600000, weekly: DAY };
function attachQuotaTrends(provider, now = Date.now()) {
  if (provider.kind !== 'quota' || provider.status === 'unavailable') return provider;
  const history = readQuotaHistory(provider.id);
  for (const key of ['five', 'weekly']) {
    const w = provider[key]; if (!w) continue;
    // Some providers (Codex) report a weekly window in the "five" slot, so size by window length when known.
    const long = w.windowMs ? w.windowMs >= DAY : key === 'weekly';
    const lookbackMs = long ? QUOTA_LOOKBACK.weekly : QUOTA_LOOKBACK.five;
    w.trend = quotaTrend(history, key, { now, lookbackMs, remaining: w.remainingPercent, resetAt: w.resetAt, chartMs: long ? 7 * DAY : 5 * 3600000 });
  }
  return provider;
}
// Codex session logs carry past rate-limit snapshots; use them to seed history so a rate shows immediately.
function seedCodexHistory(provider, sessionsDir = paths.codex) {
  if (readQuotaHistory(provider.id).length) return;
  const rows = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const dir = codexDay(new Date(Date.now() - offset * DAY), sessionsDir);
    let files = []; try { files = fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')); } catch { continue; }
    for (const file of files) {
      let text = ''; try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.includes('rate_limits')) continue;
        let event; try { event = JSON.parse(line); } catch { continue; }
        const at = epoch(event?.timestamp); const limits = event?.payload?.rate_limits;
        if (at && limits) rows.push(quotaProvider(provider.id, 'Codex', limits, at));
      }
    }
  }
  rows.sort((a, b) => a.fetchedAt - b.fetchedAt).forEach((row) => recordQuota(row));
}
let cache = { at: 0, data: null };
async function usage() {
  if (cache.data && Date.now() - cache.at < 8000) return cache.data;
  const config = readJson(paths.config) || {};
  const claudeEntries = quotaAccounts(config, 'claude');
  const codexEntries = quotaAccounts(config, 'codex');
  const claudeAccounts = await Promise.all(claudeEntries.map(readClaudeLive));
  const codexAccounts = await Promise.all(codexEntries.map(readCodexLive));
  codexAccounts.forEach((p, i) => seedCodexHistory(p, codexEntries[i].sessionsDir || paths.codex));
  [...claudeAccounts, ...codexAccounts].forEach((p) => { recordQuota(p); attachQuotaTrends(p); });
  const anthropicApi = configuredBalance('anthropicApi', 'Anthropic API', config)
    || unavailable('anthropicApi', 'Anthropic API', 'balance', 'See Claude Console for your available API credits.');
  const kilo = await readKilo(config);
  const openRouter = await readOpenRouter(config);
  const providers = [...claudeAccounts, ...codexAccounts, kilo, openRouter, anthropicApi, ...await readAgyAccounts(config)];
  cache = { at: Date.now(), data: { generatedAt: Date.now(), refreshMs: REFRESH_MS, providers } };
  return cache.data;
}

function html() { return fs.readFileSync(path.join(ROOT, 'dashboard.html'), 'utf8'); }
const monitors = require('./monitors');
const memo = new Map();
async function cached(key, ms, fn) {
  const hit = memo.get(key); if (hit && Date.now() - hit.at < ms) return hit.data;
  const data = await fn(); memo.set(key, { at: Date.now(), data }); return data;
}
const api = {
  '/api/usage': usage,
  '/api/activity': () => cached('activity', 8000, async () => ({ generatedAt: Date.now(), headroom: await monitors.headroom(), tools: monitors.tools() })),
  '/api/local': (q) => {
    const range = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY }[q.get('range')] ? q.get('range') : '24h';
    return cached('local:' + range, 5000, async () => ({ generatedAt: Date.now(), ...await monitors.localLlm(), range, series: monitors.series({ '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY }[range]) }));
  },
};
// Read-only proxy so each headroom dashboard can sit in a tab (works over the tailnet too, where 127.0.0.1 would not).
const HR_PATHS = /^\/(dashboard(\/static\/[\w.-]+)?|stats|stats-history|stats-lifetime|health|transformations\/feed)(\?.*)?$/;
function proxyHeadroom(req, res, port, rest) {
  if (req.method !== 'GET' || !HR_PATHS.test(rest)) { res.writeHead(403); return res.end('Read-only headroom view'); }
  const prefix = req.url.slice(0, req.url.length - rest.length);
  http.get({ host: '127.0.0.1', port, path: rest, timeout: 10000 }, (up) => {
    const type = up.headers['content-type'] || '';
    if (!type.includes('text/html')) { res.writeHead(up.statusCode, { 'Content-Type': type, 'Cache-Control': 'no-store' }); return up.pipe(res); }
    let body = ''; up.setEncoding('utf8'); up.on('data', (c) => { body += c; });
    up.on('end', () => {
      body = body.replace(/(["'`(])\/(dashboard|stats|health|transformations)/g, `$1${prefix}/$2`);
      res.writeHead(up.statusCode, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body);
    });
  }).on('error', (e) => { res.writeHead(502); res.end(`headroom :${port} unreachable: ${e.message}`); });
}
function prewarmJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function prewarmRoute(req, res) {
  try {
    if (req.method === 'GET') return prewarmJson(res, 200, prewarm.view());
    if (req.method !== 'PUT') {
      res.setHeader('Allow', 'GET, PUT');
      return prewarmJson(res, 405, { error: 'Method not allowed.' });
    }
    const origin = req.headers.origin;
    const host = req.headers.host || '';
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
    const tailnet = /\.ts\.net(:\d+)?$/i.test(host) && req.headers['tailscale-user-login'];
    const sameOrigin = origin === `http://${host}` || origin === `https://${host}`;
    if (!sameOrigin || !(local || tailnet || origin === process.env.LLM_FUEL_ORIGIN)) {
      return prewarmJson(res, 403, { error: 'Open LLM Fuel on localhost or through its trusted dashboard address to edit schedules.' });
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return prewarmJson(res, 415, { error: 'Expected JSON.' });
    }
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4096) return prewarmJson(res, 413, { error: 'Schedule request is too large.' });
    }
    let input;
    try { input = JSON.parse(body); }
    catch { return prewarmJson(res, 400, { error: 'Could not read the schedule request.' }); }
    return prewarmJson(res, 200, prewarm.update(input));
  } catch (error) {
    if (error instanceof RangeError) return prewarmJson(res, 400, { error: error.message });
    console.error('Pre-warm settings:', error.message);
    return prewarmJson(res, 500, { error: 'Could not read or save the pre-warm schedules.' });
  }
}
const server = http.createServer(async (req, res) => {
  const route = req.url.split('?')[0];
  if (route === '/api/prewarm') return prewarmRoute(req, res);
  if (api[route]) {
    let data; try { data = await api[route](new URL(req.url, 'http://x').searchParams); } catch (e) { data = { error: e.message }; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(data));
  }
  const hr = req.url.match(/^\/hr\/([\w-]+)(\/.*)$/);
  if (hr) {
    const inst = monitors.HEADROOM.find((i) => i.name === hr[1]);
    if (!inst) { res.writeHead(404); return res.end('unknown headroom instance'); }
    return proxyHeadroom(req, res, inst.port, hr[2]);
  }
  if (req.url === '/' || req.url.startsWith('/?')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(html());
  }
  res.writeHead(404); res.end('Not found');
});
if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`LLM Fuel: http://${HOST}:${PORT}`));
  // Keep sampling Kilo balance and Claude/Codex quotas even when no dashboard tab is open.
  const sample = () => usage().catch(() => {});
  sample(); setInterval(sample, 5 * 60000).unref();
  const checkPrewarm = () => prewarm.tick().catch((error) => console.error('Pre-warm scheduler:', error.message));
  checkPrewarm();
  setInterval(checkPrewarm, 15_000).unref();
  monitors.startSampling();
}
module.exports = { quotaWindow, quotaProvider, readCodex, usage, server, balanceTrend, cleanBalances, quotaTrend, kiloError, claudePrepaidBalance, applyClaudeUsage };

'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const exec = promisify(execFile);
const MAX_DELAY = 5 * 60_000;

function occurrence(now, { day, time }, next) {
  const date = new Date(now);
  const [hour, minute] = time.split(':').map(Number);
  date.setHours(hour, minute, 0, 0);
  const interval = day === null ? 1 : 7;
  if (day !== null) date.setDate(date.getDate() - (date.getDay() - day + 7) % 7);
  if (next && date <= now) date.setDate(date.getDate() + interval);
  if (!next && date > now) date.setDate(date.getDate() - interval);
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

async function runPrewarm({ tool, cliHome, authFile }) {
  const standardAuthName = tool === 'claude' ? '.credentials.json' : 'auth.json';
  if (path.basename(authFile) !== standardAuthName) {
    throw new Error(`This CLI requires the profile’s credential file to be named ${standardAuthName}.`);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_CONFIG_DIR$|OPENAI_|CODEX_|CHATGPT_)/i.test(name)));
  env.PATH = [path.join(os.homedir(), '.local', 'bin'), path.dirname(process.execPath), env.PATH]
    .filter(Boolean).join(path.delimiter);
  env[tool === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = cliHome;
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'llm-fuel-prewarm-'));
  const options = { cwd, env, timeout: 90_000, maxBuffer: 128 * 1024, windowsHide: true };
  try {
    if (tool === 'claude') {
      const { stdout } = await exec('claude', ['auth', 'status', '--json'], options).catch(() => {
        throw new Error('Claude subscription sign-in could not be verified.');
      });
      const auth = JSON.parse(stdout);
      if (!auth.loggedIn || auth.authMethod !== 'claude.ai' || auth.apiProvider !== 'firstParty') {
        throw new Error('Sign in to this Claude profile with a Claude subscription.');
      }
      const result = await exec('claude', [
        '--print', '--safe-mode', '--no-session-persistence', '--setting-sources', '',
        '--disable-slash-commands', '--tools', '', '--strict-mcp-config',
        '--model', 'haiku', '--effort', 'low', '--max-budget-usd', '0.01', '--system-prompt', 'Reply OK.',
        '--output-format', 'json', '--', 'OK',
      ], options).catch(cliFailure);
      const response = JSON.parse(result.stdout);
      if (response.is_error || !response.result) {
        throw new Error(response.errors?.[0] || response.result || 'Claude returned no reply.');
      }
    } else {
      const provider = ['-c', 'model_provider="openai"'];
      const auth = await exec('codex', ['login', 'status', ...provider], options).catch(() => null);
      if (!auth || !/Logged in using ChatGPT/i.test(auth.stdout + auth.stderr)) {
        throw new Error('Sign in to this Codex profile with ChatGPT.');
      }
      const instructions = path.join(cwd, 'instructions.txt');
      await fsp.writeFile(instructions, 'Reply OK.');
      const result = await exec('codex', [
        '-a', 'never', 'exec', ...provider, '--ignore-user-config', '--ignore-rules',
        '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check',
        '--disable', 'shell_tool', '--disable', 'image_generation', '--disable', 'plugins',
        '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
        '-c', `model_instructions_file=${JSON.stringify(instructions)}`,
        '--model', 'gpt-6-luna', '-c', 'model_reasoning_effort="low"', 'OK',
      ], options).catch(cliFailure);
      if (!result.stdout.trim()) throw new Error('Codex returned no reply.');
    }
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
}

function cliFailure(error) {
  if (error.killed) throw new Error('The request timed out.');
  if (error.code === 'ENOENT') throw new Error('The CLI was not found on the dashboard server.');
  let detail;
  try {
    const response = JSON.parse(error.stdout);
    detail = response.errors?.[0] || response.result;
  } catch {}
  detail ||= error.stderr?.match(/^\s*Error:\s*(.+)/im)?.[1];
  throw new Error(detail || `The CLI exited with status ${error.code || 'unknown'}.`);
}

function prewarmScheduler({ file, accounts, run = runPrewarm }) {
  let state;
  function load() {
    if (state) return state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      state = {};
    }
    return state;
  }
  function save(id, entry) {
    const next = { ...load(), [id]: entry };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
    state = next;
  }
  function schedule(account) {
    return { enabled: false, ...account.defaults, ...load()[account.key] };
  }
  function view(now = new Date()) {
    return {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      schedules: accounts().map((account) => {
        const { enabled, day, time, last } = schedule(account);
        return { id: account.key, tool: account.tool, label: account.label, enabled, day, time,
          last: last || null, nextAt: enabled ? occurrence(now, { day, time }, true) : null };
      }),
    };
  }
  function update(input, now = new Date()) {
    const account = accounts().find((entry) => entry.key === input?.id);
    if (!account || typeof input.enabled !== 'boolean' || typeof input.time !== 'string' ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time) ||
        (account.tool === 'codex' && (!Number.isInteger(input.day) || input.day < 0 || input.day > 6))) {
      throw new RangeError('Select a valid account, day and time.');
    }
    const current = schedule(account);
    const { enabled, time } = input;
    const day = account.tool === 'codex' ? input.day : null;
    if (enabled !== current.enabled || time !== current.time || day !== current.day) {
      save(account.key, { ...current, enabled, time, day, changedAt: now.getTime() });
    }
    return view(now);
  }
  const running = new Set();
  async function tick(now = new Date()) {
    await Promise.all(accounts().map(async (account) => {
      const current = schedule(account);
      if (!current.enabled || running.has(account.key)) return;
      const due = occurrence(now, current, false);
      // Use the calendar day as the key so an elapsed run stays claimed after a time edit or DST fallback.
      const date = new Date(due).toDateString();
      if (due <= current.changedAt || now - due >= MAX_DELAY || current.last?.date === date) return;

      const started = { date, at: now.getTime(), status: 'started' };
      save(account.key, { ...current, last: started });
      running.add(account.key);
      let last;
      try {
        await run(account);
        last = { ...started, status: 'succeeded' };
      } catch (error) {
        last = { ...started, status: 'failed', message: String(error.message).replace(/\s+/g, ' ').slice(0, 240) };
      } finally {
        running.delete(account.key);
      }
      save(account.key, { ...schedule(account), last });
    }));
  }
  return { view, update, tick };
}

module.exports = { prewarmScheduler };

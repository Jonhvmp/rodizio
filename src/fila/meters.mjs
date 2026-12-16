// Official CLI readers. No credential files, shared "active account" or model probes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { burnRate } from '../insights.mjs';
import { findClaude } from '../claudecli.mjs';
import { readJson, writeJsonAtomic, run } from '../util.mjs';

const MINUTE = 60_000;
const STALE = 16 * MINUTE;
const THRESHOLD = { claude: 70, codex: 85 };
const extraProfile = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)
  && !['codex', 'principal', 'ergo'].includes(id);
const emailOf = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+$/.test(v) && v.length < 255 ? v : undefined;

class ReadingError extends Error {}
function check(ok, message = 'Leitura de cota incompleta') {
  if (!ok) throw new ReadingError(message);
}

// Avoid inheriting API credentials, alternate providers, workspace hooks or an active session.
function cliEnv(dir) {
  const env = {};
  for (const k of ['HOME', 'PATH', 'USER', 'LANG', 'LC_ALL', 'TERM', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
    'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  if (dir && dir !== path.join(os.homedir(), '.claude')) env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

function profileNames(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && extraProfile(e.name)).map(e => e.name).sort();
}

const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });
const codexFlags = ['-c', 'cli_auth_credentials_store="file"'];

function validAuth(dir) {
  const auth = exists(path.join(dir, 'auth.json'));
  return auth?.isFile() && auth.nlink === 1 && auth.uid === process.getuid();
}

export function newCodexPath(home, alias) {
  check(extraProfile(alias), 'Apelido de perfil inválido.');
  const root = path.resolve(home, 'codex-profiles');
  check(!exists(root) || exists(root).isDirectory(), 'Pasta de contas GPT inválida.');
  const dest = path.join(root, alias);
  check(!exists(dest), 'Esse apelido de conta GPT já existe. Escolha outro.');
  return dest;
}

function codexDirectory(home, id) {
  if (id === 'codex') return path.join(os.homedir(), '.codex');
  const alias = typeof id === 'string' && id.startsWith('codex:') && id.slice(6);
  check(extraProfile(alias), 'Conta GPT inválida.');
  const root = path.resolve(home, 'codex-profiles');
  const dir = path.join(root, alias);
  check(exists(root)?.isDirectory() && exists(dir)?.isDirectory() && validAuth(dir),
    'A conta GPT selecionada não está conectada.');
  return dir;
}

function directory(home, id, create = false) {
  if (id === 'principal' && !create) return path.join(os.homedir(), '.claude');
  check(extraProfile(id), 'Use um apelido de até 40 letras minúsculas, números, hífen ou sublinhado. principal, codex e ergo são reservados.');
  const root = path.resolve(home, 'profiles');
  const dir = path.join(root, id);
  for (const part of [root, dir]) {
    if (create && !fs.existsSync(part)) fs.mkdirSync(part, { mode: 0o700 });
    check(fs.lstatSync(part, { throwIfNoEntry: false })?.isDirectory(), 'Perfil ausente ou caminho inválido');
  }
  return dir;
}

async function interactiveLogin(cwd, gpt) {
  const env = gpt ? { ...cliEnv(), CODEX_HOME: cwd } : cliEnv(cwd);
  if (fs.existsSync('/usr/bin/brave-browser')) {
    const { fileURLToPath } = await import('node:url');
    env.BROWSER = fileURLToPath(new URL('../../bin/rodizio-login', import.meta.url));
  }
  await new Promise((resolve, reject) => {
    const child = spawn(gpt ? 'codex' : findClaude(env),
      gpt ? ['login', ...codexFlags] : ['auth', 'login', '--claudeai'], { cwd, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('Login não concluído.')));
  });
}

export async function login(home, id) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  await interactiveLogin(directory(home, id, true), false);
}

export async function loginCodex(home, alias) {
  const root = path.dirname(newCodexPath(home, alias));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Keep incomplete logins invisible. A failed login never replaces a working profile.
  const dir = fs.mkdtempSync(path.join(root, '.login-'));
  try {
    await interactiveLogin(dir, true);
    check(validAuth(dir), 'O Codex não salvou o login neste perfil.');
    fs.chmodSync(path.join(dir, 'auth.json'), 0o600);
    const { email } = await readCodex(dir, dir);
    const known = readJson(path.join(home, 'meters.json'), {});
    check(!Object.entries(known).some(([key, value]) => (key === 'codex' || key.startsWith('codex:')) &&
      value?.email?.toLowerCase() === email.toLowerCase()), 'Esta conta GPT já está conectada. Use outro login.');
    fs.renameSync(dir, newCodexPath(home, alias));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Claude reports the reset time with a few milliseconds of difference on every read.
// A reset within half an hour of the stored one is the same window.
function previousAlert(alerts, w) {
  let level = 0;
  for (const [stored, value] of Object.entries(alerts ?? {})) {
    const cut = stored.lastIndexOf('/');
    if (stored.slice(0, cut) !== w.key) continue;
    const at = stored.slice(cut + 1) === 'null' ? null : Number(stored.slice(cut + 1));
    if (at === w.resetsAt || (at !== null && w.resetsAt !== null && Math.abs(at - w.resetsAt) < 30 * MINUTE))
      level = Math.max(level, Number(value) || 0);
  }
  return level;
}

function makeWindow(key, label, used, resetsAt, at) {
  check(Number.isFinite(used) && used >= 0 && used <= 100);
  check(resetsAt === null || (Number.isSafeInteger(resetsAt) && resetsAt > at && resetsAt < 8.64e15),
    'Renovação vencida ou inválida');
  return { key, label, used, resetsAt, at };
}

export function claudeReport(report, at) {
  const rates = report?.rate_limits;
  check(Array.isArray(rates?.limits) && rates.limits.length, 'Claude sem limites informados');
  const windows = rates.limits.map(r => {
    const scope = [r.scope?.model?.display_name, r.scope?.surface?.display_name]
      .filter(v => typeof v === 'string').join(' · ').replace(/[\x00-\x1f]/g, '').slice(0, 80);
    const labels = { session: '5 h', weekly_all: 'Semana', weekly_scoped: 'Semana específica' };
    check(Object.hasOwn(labels, r.kind), 'Janela desconhecida do Claude');
    const label = scope ? labels[r.kind] + ' · ' + scope : labels[r.kind];
    const key = r.kind === 'weekly_scoped' ? 'scope:' + scope : r.kind;
    return makeWindow(key, label, r.percent, r.resets_at === null ? null : Date.parse(r.resets_at), at);
  });
  check(windows.some(w => w.key === 'weekly_all'), 'Falta a cota semanal geral do Claude');
  // Do not authorize work on an account that can spill over onto paid usage.
  const blocked = rates.extra_usage?.is_enabled === true ? 'Créditos extras ativos no Claude' : '';
  return { windows, blocked };
}

export function codexReport(result, at) {
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  check(bucket && (!bucket.limitId || bucket.limitId === 'codex'), 'Cota do Codex indisponível');
  const windows = [bucket.primary, bucket.secondary].filter(w => w != null).map(w => {
    const m = w.windowDurationMins;
    check(Number.isInteger(m) && m > 0);
    const key = m === 10080 ? 'weekly_all' : m === 300 ? 'session' : String(m);
    const label = m === 10080 ? 'Semana' : m % 60 === 0 ? m / 60 + ' h' : m + ' min';
    check(w.resetsAt === null || Number.isSafeInteger(w.resetsAt));
    return makeWindow(key, label, w.usedPercent, w.resetsAt === null ? null : w.resetsAt * 1000, at);
  });
  check(windows.length, 'Codex sem janelas de uso');
  const blocked = bucket.rateLimitReachedType && !windows.some(w => w.used >= THRESHOLD.codex)
    ? 'Bloqueio do Codex sem confirmação pela cota' : '';
  return { windows, blocked };
}

async function readClaude(cwd, profile) {
  const env = cliEnv(profile);
  const bin = findClaude(env);
  async function identity() {
    const status = await run([bin, 'auth', 'status', '--json'], { env, cwd, timeoutMs: 8_000 });
    check(status.code === 0, 'Verifique o login do Claude');
    const a = JSON.parse(status.out);
    check(a.loggedIn && a.authMethod === 'claude.ai' && a.apiProvider === 'firstParty' && emailOf(a.email),
      'É necessário entrar com a assinatura do Claude');
    return { email: a.email, org: a.orgId };
  }
  const before = await identity();
  const usage = await run([bin, '--safe-mode', '--strict-mcp-config', '--no-session-persistence',
    '--output-format', 'stream-json', '--verbose', '--tools', '', '-p', '/usage'], { cwd, env, timeoutMs: 25_000 });
  check(usage.code === 0, 'Falha ao consultar /usage do Claude');
  const rows = usage.out.trim().split(/\r?\n/).map(line => JSON.parse(line));
  check(rows.some(r => r.type === 'result' && !r.is_error && r.subtype === 'success'), 'Claude sem resposta completa');
  const row = rows.find(r => r.type === 'assistant' && (r.usage_report || r.message?.usage_report));
  const after = await identity();
  check(after.email === before.email && after.org === before.org, 'Conta alterada durante a leitura');
  return { email: after.email, ...claudeReport(row?.usage_report ?? row?.message?.usage_report, Date.now()) };
}

async function readCodex(cwd, dir) {
  // Stdio JSON-RPC, no thread, turn, model request or reset-credit action.
  const isolated = dir && dir !== path.join(os.homedir(), '.codex');
  const child = spawn('codex', ['app-server', '--listen', 'stdio://', ...(isolated ? codexFlags : [])], {
    cwd, env: isolated ? { ...cliEnv(), CODEX_HOME: dir } : cliEnv(), stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  let error = false;
  child.on('error', () => { error = true; lines.close(); });
  child.stdin.on('error', () => { error = true; lines.close(); });
  const send = o => child.stdin.write(JSON.stringify(o) + '\n');
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'rodizio', title: 'Rodízio', version: '2.0' } } });
    let email, report;
    const models = [];
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (![1, 2, 3, 4].includes(msg.id)) continue;
      check(!msg.error && msg.result && !error, 'Codex indisponível. Confira a sessão do ChatGPT.');
      if (msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (msg.id === 2) {
        const a = msg.result.account;
        check(a?.type === 'chatgpt', 'É necessário entrar no Codex com ChatGPT');
        email = emailOf(a.email);
        check(email, 'Confira o e-mail da conta ChatGPT no Codex.');
        send({ id: 3, method: 'account/rateLimits/read' });
      } else if (msg.id === 3) {
        report = codexReport(msg.result, Date.now());
        send({ id: 4, method: 'model/list', params: { limit: 60, includeHidden: false } });
      } else {
        for (const m of msg.result.data ?? []) {
          if (!m.hidden && typeof m.model === 'string' && Array.isArray(m.supportedReasoningEfforts))
            models.push({ model: m.model, efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort) });
        }
        check(models.length > 0, 'Catálogo de modelos do Codex indisponível.');
        return { email, ...report, models };
      }
    }
    throw new ReadingError('Falha ao consultar o Codex');
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    force.unref();
    child.once('close', () => clearTimeout(force));
  }
}

function forecast(history, w, threshold) {
  if (w.resetsAt === null || w.used >= threshold) return;
  const five = w.key === 'session';
  const same = history.filter(p => p.key === w.key && p.resetsAt === w.resetsAt);
  const rows = same.map(p => five ? [p.at / 1000, null, p.used, null, p.resetsAt / 1000]
    : [p.at / 1000, p.used, null, p.resetsAt / 1000, null]);
  const rate = burnRate({ history: { profile: rows } }, 'profile', w.at / 1000, five ? 'fiveHour' : 'weekly');
  if (rate === null) return;
  const minutes = Math.ceil((threshold - w.used) * 60 / rate);
  if (rate <= 0 || w.at + minutes * MINUTE >= w.resetsAt) return 'Renova antes da reserva, no ritmo atual';
  return 'Reserva em ~' + (minutes < 60 ? minutes + ' min' : (minutes / 60).toFixed(1) + ' h');
}

function desktopNotify(title, message) {
  if (process.platform === 'linux') return run(['notify-send', '--app-name=Rodízio', '--', title, message], { timeoutMs: 5_000 });
}

export class Meters {
  constructor(home, { notify = desktopNotify, now = Date.now, claude = readClaude, codex = readCodex } = {}) {
    this.home = path.resolve(home);
    this.cwd = path.join(this.home, 'consultas');
    fs.mkdirSync(this.cwd, { mode: 0o700, recursive: true });
    this.file = path.join(this.home, 'meters.json');
    this.data = new Map(Object.entries(readJson(this.file, {})));
    this.now = now;
    this.notify = notify;
    this.read = { claude, codex };
  }

  profileDir(id) { return directory(this.home, id); }

  codexDir(id) { return codexDirectory(this.home, id); }

  profiles() {
    const claude = profileNames(path.join(this.home, 'profiles'));
    const root = path.join(this.home, 'codex-profiles');
    const gpt = profileNames(root).filter(alias => validAuth(path.join(root, alias)));
    return [
      ...['principal', ...claude].map(id => ({ id, provider: 'claude', name: id === 'principal' ? 'Principal' : id })),
      { id: 'codex', provider: 'codex', name: 'Codex' },
      ...gpt.map(alias => ({ id: 'codex:' + alias, provider: 'codex', name: 'GPT · ' + alias })),
    ];
  }

  view() {
    const now = this.now();
    return this.profiles().map(profile => {
      const { id, provider } = profile;
      const data = this.data.get(id);
      const at = data?.at ?? 0;
      const windows = data?.windows ?? [];
      const threshold = THRESHOLD[provider];
      const limit = windows.find(w => !w.key.startsWith('scope:') && w.used >= threshold);
      let reason = data?.error || data?.blocked;
      if (!reason && (!windows.length || !at)) reason = 'Aguardando leitura';
      if (!reason && (now - at > STALE || now < at || windows.some(w => w.resetsAt !== null && w.resetsAt <= now)))
        reason = 'Leitura vencida';
      if (!reason && !limit && windows.some(w => w.used >= threshold))
        reason = 'Confira a cota específica do modelo';
      const state = reason ? 'unknown' : limit ? 'limit' : 'ready';
      return { ...profile, email: data?.email, at, state, threshold,
        reason: reason || (limit ? limit.label + ' atingiu a reserva de ' + (100 - threshold) + '%' : 'Disponível'),
        windows: windows.map(w => ({ ...w, forecast: state === 'ready' ? forecast(data.history, w, threshold) : undefined })),
        ...(provider === 'codex' ? { models: data?.models ?? [] } : {}),
        history: data?.history ?? [] };
    });
  }

  refresh() {
    // A manual check can coincide with the timer or with dispatch. Share the same reading.
    this.pending ??= this.collect().finally(() => { this.pending = null; });
    return this.pending;
  }

  async collect() {
    const profiles = this.profiles();
    const one = async ({ id, provider, name }) => {
      let old = this.data.get(id);
      try {
        const dir = provider === 'claude' ? this.profileDir(id) : this.codexDir(id);
        const { email, windows, blocked, models } = await this.read[provider](this.cwd, dir);
        if (email !== old?.email) old = null;
        const at = this.now();
        const history = (old?.history ?? []).filter(p => p.at > at - 7 * 86400_000 && p.at < at - MINUTE);
        history.push(...windows);
        // Only an exhausted weekly quota is worth a desktop notice: the queue already waits by itself.
        const alerts = {};
        for (const w of windows) {
          const key = w.key + '/' + w.resetsAt;
          const weekly = w.key === 'weekly_all' || w.key.startsWith('scope:');
          const level = weekly && w.used >= 100 ? 100 : 0;
          const prev = previousAlert(old?.alerts, w);
          alerts[key] = Math.max(level, prev);
          if (level > prev) {
            Promise.resolve().then(() => this.notify(name + ' · ' + w.label, 'Cota esgotada. A fila espera a renovação sozinha.')).catch(() => {});
          }
        }
        this.data.set(id, { at, email, windows, blocked, models, history: history.slice(-2500), alerts });
      } catch (e) {
        this.data.set(id, { ...old, error: e instanceof ReadingError ? e.message : 'Falha de leitura. Verifique o login e a versão do CLI.' });
      }
    };
    // Bound process count: at most one Claude and one Codex reader in parallel.
    await Promise.all(['codex', 'claude'].map(async provider => {
      for (const p of profiles) if (p.provider === provider) await one(p);
    }));
    for (const id of this.data.keys()) if (!profiles.some(p => p.id === id)) this.data.delete(id);
    writeJsonAtomic(this.file, Object.fromEntries(this.data));
    return this.view();
  }
}

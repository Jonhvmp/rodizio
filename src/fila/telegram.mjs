import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeJsonAtomic } from '../util.mjs';

const labels = { draft: 'Rascunho', queued: 'Na fila', running: 'Em execução', paused: 'Pausado',
  done: 'Concluído', validation: 'Validando', needs_changes: 'Correção necessária', review: 'Aguardando o Opus', waiting: 'Aguardando', cancelled: 'Cancelado' };
const usd = n => 'US$ ' + n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const clean = value => String(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
const label = b => b.status === 'needs_changes' && b.evidenceWait ? 'Aguardando testes' : labels[b.status];
const brief = b => b.id + ' · ' + label(b) + ' · ' + clean(b.title);
const configPath = home => join(home, 'telegram.json');

function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Called only after the user has set up a separate bot on this host.
export function prepareTelegram(home, base = os.homedir()) {
  const hermes = join(base, '.hermes');
  const env = fs.readFileSync(join(hermes, '.env'), 'utf8');
  const owner = env.match(/^TELEGRAM_ALLOWED_USERS=["']?([1-9]\d{0,18})["']?\s*$/m)?.[1];
  if (!owner || !botToken(base)) throw new Error('Configure no Hermes um bot próprio do Fedora e apenas o seu usuário permitido.');
  const gateway = JSON.parse(fs.readFileSync(join(hermes, 'gateway_state.json'), 'utf8'));
  if (gateway.gateway_state !== 'running' || gateway.platforms?.telegram?.state !== 'connected')
    throw new Error('Telegram desconectado nesta máquina. Use um bot próprio em cada máquina.');
  const target = join(hermes, 'plugins', 'rodizio-telegram');
  const source = join(home, 'app', 'hermes', 'plugin');
  fs.accessSync(join(source, 'plugin.yaml'));
  fs.mkdirSync(join(hermes, 'plugins'), { recursive: true });
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!existing) fs.symlinkSync(source, target);
  else if (!existing.isSymbolicLink() || fs.readlinkSync(target) !== source)
    throw new Error('Já existe outro plugin rodizio-telegram.');
  writeJsonAtomic(configPath(home), { owner, token: randomBytes(32).toString('hex') });
}

function botToken(base = os.homedir()) {
  const env = fs.readFileSync(join(base, '.hermes', '.env'), 'utf8');
  return env.match(/^TELEGRAM_BOT_TOKEN=["']?(\d+:[A-Za-z0-9_-]{20,})["']?\s*$/m)?.[1];
}

export function telegramConfig(home) {
  const file = configPath(home);
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) return null;
  const { owner, token } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (typeof owner !== 'string' || !/^[1-9]\d{0,18}$/.test(owner) || !/^[a-f0-9]{64}$/.test(token)) return null;
  return { owner, token };
}

function balance(e) {
  return ['Ergo · ' + e.month + ' UTC' + (e.enabled ? '' : ' · desligado'),
    usd(e.spent) + ' usados · ' + usd(e.reserved) + ' reservados',
    usd(e.available) + ' livres de ' + usd(e.limit) + ' · ' + usd(e.batchLimit) + ' por lote'].join('\n');
}

function review(b, state) {
  const account = state.accounts.find(a => a.id === b.profile);
  const codexProfile = b.codexProfile ?? 'codex';
  const codex = state.accounts.find(a => a.id === codexProfile);
  const steps = b.steps.map((s, i) => [
    'Etapa ' + (i + 1) + ' · ' + (s.mode === 'write' ? 'Editar cópia' : 'Leitura') + (b.version === 3 ? ' · ' + s.category + ' · ' + s.model + ' · ' + s.effort +
      (s.critical ? ' · crítica' : '') + '\nCritérios ' + JSON.stringify(s.criteria) : ' · preferência ' + s.prefer),
    'Título ' + JSON.stringify(clean(s.title)), 'Pedido ' + JSON.stringify(s.prompt)
  ].join('\n'));
  const text = [brief(b), 'Projeto ' + JSON.stringify(b.project), 'Commit ' + b.base,
    'Claude ' + b.profile + ' e ' + (codexProfile === 'codex' ? 'Codex' : codexProfile) + (b.version === 3 ? ' · modelos fixos por etapa' : ' · pode alternar entre essas assinaturas'),
    ...(b.version === 3 ? [b.critical ? 'Revisão final obrigatória do Opus' : 'Lote normal', 'Contexto ' + JSON.stringify(b.context)] : []),
    b.ergo && state.ergo.enabled ? 'Ergo somente para triagem elegível após limite das duas assinaturas.' :
      'Ergo desligado para este lote.', balance(state.ergo), ...steps].join('\n');
  // Bind the challenge to every decision, including identities and the terms of the budget.
  const fingerprint = JSON.stringify([b.id, b.base, b.project, b.title, b.profile, b.ergo, b.steps, b.revision, b.critical, b.context,
    account?.email, codexProfile, codex?.email, state.ergo.enabled, state.ergo.limit, state.ergo.batchLimit]);
  return { text, fingerprint };
}

export function telegramBridge(config, queue, { now = Date.now, fetchImpl = fetch, getBot = botToken } = {}) {
  const challenges = new Map();
  const authorized = token => Boolean(config && equal(token, config.token));
  function command({ command, args, owner }) {
    if (!config || !equal(owner, config.owner) || typeof args !== 'string') return 'Comando não autorizado.';
    const state = queue.view();
    const { batches, accounts, ergo } = state;
    if (command === 'rstatus') return [
      ...accounts.map(a => clean(a.name) + ' · ' + clean(a.reason) + '\n' +
        a.windows.map(w => clean(w.label) + ' ' + w.used + '%').join(' · ')),
      balance(ergo), state.paused ? 'Fila pausada' : 'Fila ativa'
    ].join('\n');
    if (command === 'rgastos') return [balance(ergo),
      ...ergo.projects.filter(p => p.project.startsWith('Hermes · ')).map(p => p.project + ' · ' + usd(p.spent))].join('\n');
    if (command === 'rfila') return batches.length ?
      batches.slice(0, 12).map(brief).join('\n') + '\nUse /rver ID para conferir.' : 'Fila vazia.';
    const [id, code, extra] = args.split(' ');
    if (!/^[0-9a-f]{16}$/.test(id) || extra !== undefined) return 'Confira o identificador em /rfila.';
    const b = batches.find(item => item.id === id);
    if (!b) return 'Lote desconhecido.';
    if (b.status !== 'draft') return [brief(b), b.steps.filter(s => s.status === 'done').length +
      '/' + b.steps.length + ' etapas · ' + usd(b.spent), 'Confira os arquivos e relatórios no painel.'].join('\n');
    if (b.ergo && (!ergo.enabled || b.version !== 3)) return 'Reveja a autorização do Ergo no painel.';
    const current = review(b, state);
    const again = 'Reveja o lote com /rver ' + id + ' para receber outro código.';
    if (command === 'rver' && !code) {
      challenges.delete(id);
      if (current.text.length > 3300 || /[\p{Cf}]/u.test(current.text)) return 'Revise e aprove este lote no painel do Fedora.';
      const value = randomBytes(4).toString('hex');
      challenges.set(id, { value, fingerprint: current.fingerprint, until: now() + 300000 });
      return [current.text, '', 'Confira todas as etapas. Código de uso único válido por 5 minutos.',
        '/raprovar ' + id + ' ' + value, '/rdescartar ' + id + ' ' + value].join('\n');
    }
    if (!['raprovar','rdescartar'].includes(command)) return again;
    const challenge = challenges.get(id);
    challenges.delete(id);
    if (!challenge || !equal(code, challenge.value) || now() >= challenge.until ||
        challenge.fingerprint !== current.fingerprint) return again;
    try {
      if (command === 'rdescartar') {
        queue.action({ action: 'cancel', id });
        return 'Rascunho descartado · ' + id;
      }
      queue.action({ action: 'approve', id, profile: b.profile, ergo: b.ergo,
        ...(b.codexProfile ? { codexProfile: b.codexProfile } : {}),
        ...(b.revision ? { revision: b.revision } : {}), preferences: b.steps.map(s => s.prefer) });
      return 'Lote aprovado · ' + id + (state.paused ? ' · fila pausada' : '');
    } catch { return 'Não foi possível confirmar. Verifique o commit e o lote no painel.'; }
  }
  async function notify(b) {
    if (!config || !['draft','done','paused','waiting','needs_changes','review'].includes(b.status)) return;
    // No prompts, reports, local paths, model output or error text in push notifications.
    const text = ['Rodízio · ' + label(b), 'Lote ' + b.id, '/rver ' + b.id].join('\n');
    try {
      const token = getBot();
      if (!token) throw new Error();
      const response = await fetchImpl('https://api.telegram.org/bot' + token + '/sendMessage', {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: config.owner, text, protect_content: true }),
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok || (await response.json()).ok !== true) throw new Error();
    } catch { queue.event('Aviso do Telegram não entregue. Confira o lote ' + b.id + ' no painel.'); }
  }
  return { authorized, command, notify };
}

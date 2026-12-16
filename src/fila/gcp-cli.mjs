// Terminal commands for Google Cloud accounts. A monthly ceiling authorizes spending, so the terminal
// path asks for a typed confirmation and refuses to run without an interactive terminal.
import path from 'node:path';
import { GcpLedger } from './gcp-ledger.mjs';
import { USD } from './ergo-ledger.mjs';
import { family, customRates, ratesFor, holdNano, MODELS, PRICES_READ } from './gcp-prices.mjs';
import { credentialState, defaultCredentials } from './gcp.mjs';

const USAGE_ADD = 'Use rodizio contas adicionar-gcp APELIDO --projeto ID --modelo MODELO --teto US$ ' +
  '[--regiao global] [--credencial arquivo.json] [--precos JSON].';
const USAGE_REMOVE = 'Use rodizio contas remover-gcp APELIDO.';
const OPTIONS = { '--projeto': 'project', '--modelo': 'model', '--teto': 'monthly', '--regiao': 'region',
  '--credencial': 'credentials', '--precos': 'rates' };
const OPEN = ['done', 'cancelled'];

export const money = n => 'US$ ' + n.toFixed(2).replace('.', ',');
const perMillion = n => 'US$ ' + String(Math.round(n * 1000) / 1000).replace('.', ',');

export function parseGcpArgs(args, cwd = process.cwd()) {
  const [alias, ...rest] = args;
  if (!alias || alias.startsWith('--')) throw new Error(USAGE_ADD);
  const out = { alias };
  for (let i = 0; i < rest.length; i += 2) {
    const key = OPTIONS[rest[i]];
    const value = rest[i + 1];
    if (!key || value === undefined || value.startsWith('--') || key in out) throw new Error(USAGE_ADD);
    out[key] = value;
  }
  if (!out.project || !out.model || out.monthly === undefined) throw new Error(USAGE_ADD);
  const monthly = Number(String(out.monthly).replace(',', '.'));
  if (!/^\d+([.,]\d{1,2})?$/.test(out.monthly) || !Number.isFinite(monthly))
    throw new Error('O teto mensal é um valor em dólares com até duas casas decimais, por exemplo 20 ou 12,50.');
  out.monthly = monthly;
  if (out.credentials !== undefined) out.credentials = path.resolve(cwd, out.credentials);
  if (out.rates !== undefined) {
    try { out.rates = JSON.parse(out.rates); }
    catch { throw new Error('Informe --precos como JSON, por exemplo {"input":1.5,"output":9}.'); }
  }
  return out;
}

// What the owner reads before typing the alias. Prices come from the table or from --precos.
export function describeGcp(input, existing, openBatches = 0, now = Date.now()) {
  const kind = family(input.model);
  const region = input.region ?? 'global';
  // Same rule as GcpLedger.save: omitted prices and credential stay as saved.
  const kept = input.rates === undefined && existing?.model === input.model ? existing.rates ?? undefined : input.rates;
  const custom = customRates(kept, kind);
  const rates = ratesFor(input.model, region, now, custom);
  const minimum = holdNano(rates, kind, { bytes: 0 }) / USD;
  const credentials = input.credentials ?? existing?.credentials ?? null;
  const state = credentialState(credentials ?? defaultCredentials());
  const lines = [
    (existing ? 'Atualizar' : 'Cadastrar') + ' a conta gcp:' + input.alias + ' do Google Cloud',
    'Modelo ' + input.model + ' (' + (kind === 'claude' ? 'Claude' : 'Gemini') + ' na Vertex) · projeto ' + input.project +
      ' · região ' + region,
    'Teto mensal ' + money(input.monthly) + ' (mês em UTC) · cada chamada reserva antes pelo menos ' + money(minimum),
    'Preço por milhão de tokens' + (custom ? ' (informado por você)' : ' (tabela lida em ' + PRICES_READ.split('-').reverse().join('/') + ')') + ': entrada ' +
      perMillion(rates.input) + ', saída ' + perMillion(rates.output) + (rates.above ? ', mais caro acima de ' +
      rates.above.tokens.toLocaleString('pt-BR') + ' tokens' : ''),
    'Credencial ' + (credentials ?? 'padrão do gcloud (' + defaultCredentials() + ')') +
      (state.ok ? '' : ' · atenção: ' + state.reason),
    'A cobrança sai na fatura do projeto ' + input.project + '. A conta só trabalha nos lotes que a escolherem.',
  ];
  if (existing && ['project', 'region', 'model'].some(k => (input[k] ?? (k === 'region' ? 'global' : undefined)) !== existing[k]))
    lines.push('Projeto, região ou modelo mudam: ' + (openBatches ? openBatches + ' lote(s) em aberto com esta conta vão pausar.'
      : 'lotes futuros pedem nova aprovação.'));
  return lines;
}

function batchesUsing(state, id) {
  return (state?.batches ?? []).filter(b => !OPEN.includes(b.status) && (b.profile === id || b.codexProfile === id));
}

async function confirm(ask, lines, alias) {
  const answer = await ask(lines.join('\n') + '\nDigite o apelido ' + alias + ' para confirmar: ');
  return answer.trim() === alias;
}

async function terminalAsk(question) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return await rl.question(question); }
  finally { rl.close(); }
}

// sub is adicionar-gcp or remover-gcp. ask and interactive are injected by the tests.
export async function gcpCommand({ home, sub, args, api, interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  ask = terminalAsk, log = console.log, now = Date.now }) {
  if (!interactive)
    throw new Error('O teto mensal autoriza gasto. Cadastre ou remova a conta do Google Cloud no painel ou num terminal interativo.');
  if (sub === 'adicionar-gcp') {
    const input = parseGcpArgs(args);
    const ledger = new GcpLedger(home, { now });
    try {
      const existing = ledger.get('gcp:' + input.alias);
      const state = await api().catch(() => null);
      const lines = describeGcp(input, existing, batchesUsing(state, 'gcp:' + input.alias).length, now());
      if (!(await confirm(ask, lines, input.alias))) return log('Nada foi alterado.');
      const saved = ledger.save({ ...input, region: input.region ?? 'global' });
      log('Conta ' + saved.id + ' salva · ' + saved.model + ' · teto mensal de ' + money(saved.limit) + '.');
    } finally {
      ledger.close();
    }
    return;
  }
  if (sub === 'remover-gcp') {
    const [alias, ...rest] = args;
    if (!alias || rest.length) throw new Error(USAGE_REMOVE);
    const id = 'gcp:' + alias;
    const state = await api().catch(() => null);
    if (!state) throw new Error('A fila não respondeu. Sem ela não dá para conferir os lotes que usam a conta.');
    const using = batchesUsing(state, id);
    if (using.length)
      throw new Error('Lotes em aberto usam ' + id + ': ' + using.map(b => b.id).join(', ') + '. Cancele ou conclua antes de remover.');
    const ledger = new GcpLedger(home, { now });
    try {
      const account = ledger.get(id);
      if (!account) throw new Error('Conta do Google Cloud desconhecida: ' + id + '.');
      const lines = ['Remover a conta ' + id + ' (' + account.model + ', projeto ' + account.project + ').',
        'O histórico de gastos do mês continua no total.'];
      if (!(await confirm(ask, lines, alias))) return log('Nada foi alterado.');
      ledger.remove(id);
      log('Conta ' + id + ' removida. O histórico de gastos foi preservado.');
    } finally {
      ledger.close();
    }
    return;
  }
  throw new Error(USAGE_ADD);
}

// Lines for rodizio status, contas and gastos. gcp is the state's summary; older services send none.
export function gcpLines(gcp, { projects = false } = {}) {
  if (!gcp?.accounts?.length) return [];
  const lines = [];
  for (const a of gcp.accounts) {
    lines.push('GCP ' + gcp.month + ' UTC · ' + a.id + (a.removed ? ' (removida)' : ' · ' + a.model) + ' · ' +
      money(a.spent) + ' usados · ' + money(a.reserved) + ' reservados · ' + money(a.available) + ' livres · teto ' +
      money(a.limit) + ' · previsão ' + money(a.forecast));
    if (projects) for (const p of a.projects) lines.push('  ' + p.project + ' ' + money(p.spent));
  }
  return lines;
}

export const GCP_HELP = 'rodizio contas adicionar-gcp APELIDO --projeto ID --modelo MODELO --teto US$ [--regiao R] ' +
  '[--credencial arquivo.json] [--precos JSON] | contas remover-gcp APELIDO · modelos com preço: ' + MODELS.join(', ');

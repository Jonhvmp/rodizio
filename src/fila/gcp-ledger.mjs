// Accounts that call Vertex AI with the owner's Google credentials, each with its own
// monthly ceiling (UTC month, like the Ergo). Values in SQLite are nanodollars.
import { mkdirSync, openSync, closeSync, chmodSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { USD, limitNano } from './ergo-ledger.mjs';
import { family, ratesFor, customRates, costNano, holdNano, isGcp } from './gcp-prices.mjs';

export { isGcp };
export class GcpBudgetError extends Error {}
const ALIAS = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const REGION = /^(global|us|eu|[a-z]+-[a-z]+[0-9]{1,2})$/;

function row(a) {
  if (!a) return undefined;
  const kind = family(a.model);
  return { id: a.id, alias: a.id.slice(4), project: a.project, region: a.region, model: a.model, family: kind,
    limit: a.monthly / USD, credentials: a.credentials ?? null, rates: a.rates ? JSON.parse(a.rates) : null,
    identity: 'vertex:' + a.project + '/' + a.region + '/' + a.model };
}

export class GcpLedger {
  #db;
  #now;

  constructor(home, { now = Date.now } = {}) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'gcp.sqlite');
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    this.#now = now;
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, region TEXT NOT NULL, model TEXT NOT NULL,
        monthly INTEGER NOT NULL, credentials TEXT, rates TEXT, created TEXT NOT NULL, updated TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS charges (
        id INTEGER PRIMARY KEY, account TEXT NOT NULL, started TEXT NOT NULL, month TEXT NOT NULL,
        batch TEXT NOT NULL, step TEXT NOT NULL, project TEXT NOT NULL, model TEXT NOT NULL, rates TEXT NOT NULL,
        held INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0, confirmed TEXT,
        input INTEGER, cached INTEGER, written INTEGER, output INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS gcp_charges_month ON charges(account, month);
      CREATE INDEX IF NOT EXISTS gcp_charges_batch ON charges(batch);
    `);
  }

  close() {
    this.#db.close();
  }

  // Create or update. Changing project, region or model changes the identity a batch approved.
  // An omitted credential keeps the saved one; omitted prices are kept while the model stays the same.
  save({ alias, project, region = 'global', model, monthly, credentials, rates }) {
    if (typeof alias !== 'string' || !ALIAS.test(alias)) throw new Error('Apelido inválido. Use até 40 letras minúsculas, números, hífen ou sublinhado.');
    const existing = this.get('gcp:' + alias);
    if (credentials === undefined) credentials = existing?.credentials ?? null;
    if (rates === undefined) rates = existing?.model === model ? existing.rates : null;
    if (typeof project !== 'string' || !PROJECT.test(project)) throw new Error('Confira o ID do projeto do Google Cloud.');
    if (typeof region !== 'string' || !REGION.test(region)) throw new Error('Região inválida. Use global, us, eu ou uma região como us-east5.');
    const kind = family(model);
    const custom = customRates(rates ?? undefined, kind);
    ratesFor(model, region, this.#now(), custom);
    if (credentials !== null && (typeof credentials !== 'string' || !isAbsolute(credentials) || credentials.length > 4096 || credentials.includes('\0')))
      throw new Error('Informe o caminho absoluto do arquivo de credencial ou deixe em branco para usar o gcloud.');
    const now = new Date(this.#now()).toISOString();
    this.#db.prepare(`
      INSERT INTO accounts(id,project,region,model,monthly,credentials,rates,created,updated) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET project=excluded.project, region=excluded.region, model=excluded.model,
        monthly=excluded.monthly, credentials=excluded.credentials, rates=excluded.rates, updated=excluded.updated
    `).run('gcp:' + alias, project, region, model, limitNano(monthly), credentials, custom ? JSON.stringify(custom) : null, now, now);
    return this.get('gcp:' + alias);
  }

  remove(id) {
    const held = this.#db.prepare('SELECT count(*) n FROM charges WHERE account=? AND month=? AND held>0').get(id, this.#month()).n;
    if (held) throw new Error('A conta tem chamada sem custo confirmado. Confira a reserva antes de remover.');
    // The history stays in charges so the month total does not shrink.
    const { changes } = this.#db.prepare('DELETE FROM accounts WHERE id=?').run(id);
    if (!changes) throw new Error('Conta do Google Cloud desconhecida.');
  }

  get(id) {
    return row(this.#db.prepare('SELECT * FROM accounts WHERE id=?').get(id));
  }

  list() {
    return this.#db.prepare('SELECT * FROM accounts ORDER BY id').all().map(row);
  }

  #month() {
    return new Date(this.#now()).toISOString().slice(0, 7);
  }

  #balance(id, month) {
    const account = this.#db.prepare('SELECT monthly FROM accounts WHERE id=?').get(id);
    const { spent, held } = this.#db.prepare(
      'SELECT coalesce(sum(spent),0) spent, coalesce(sum(held),0) held FROM charges WHERE account=? AND month=?'
    ).get(id, month);
    const monthly = account?.monthly ?? 0;
    return { monthly, spent, held, available: Math.max(0, monthly - spent - held) };
  }

  // Smallest possible hold for the account's model. Below it the account cannot take work.
  minimum(id) {
    const a = this.get(id);
    return a ? holdNano(ratesFor(a.model, a.region, this.#now(), a.rates ?? undefined), a.family, { bytes: 0 }) / USD : Infinity;
  }

  reserve({ account: id, batch, step, project, bytes, pdf = false }) {
    for (const [value, label] of [[batch, 'o lote'], [step, 'a etapa'], [project, 'o projeto']])
      if (typeof value !== 'string' || !value.trim()) throw new GcpBudgetError('Informe ' + label + ' para reservar o custo.');
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new GcpBudgetError('Tamanho do pedido inválido.');
    // Acquire the write lock before reading the balance, even across processes.
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const a = this.get(id);
      if (!a) throw new GcpBudgetError('Conta do Google Cloud desconhecida.');
      const started = new Date(this.#now()).toISOString();
      const rates = ratesFor(a.model, a.region, this.#now(), a.rates ?? undefined);
      const hold = holdNano(rates, a.family, { bytes, pdf });
      const b = this.#balance(id, started.slice(0, 7));
      if (b.available < hold)
        throw new GcpBudgetError('Teto mensal da conta ' + id + ' insuficiente para reservar outra chamada (US$ ' +
          (hold / USD).toFixed(2) + ').');
      const { lastInsertRowid } = this.#db.prepare(`
        INSERT INTO charges(account,started,month,batch,step,project,model,rates,held) VALUES (?,?,?,?,?,?,?,?,?)
      `).run(id, started, started.slice(0, 7), batch, step, project, a.model, JSON.stringify(rates), hold);
      this.#db.exec('COMMIT');
      return { id: lastInsertRowid, hold: hold / USD, model: a.model, family: a.family };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  // counts: fresh input, cached reads, cache writes (5 min and 1 h), output and the prompt size for the tier.
  settle(chargeId, counts, confirmed) {
    const charge = this.#db.prepare('SELECT rates, held FROM charges WHERE id=?').get(chargeId);
    if (!charge || charge.held <= 0) throw new Error('Reserva ausente ou já liquidada.');
    const cost = costNano(JSON.parse(charge.rates), counts);
    const { changes } = this.#db.prepare(`
      UPDATE charges SET held=0, spent=?, confirmed=?, input=?, cached=?, written=?, output=? WHERE id=? AND held>0
    `).run(cost, typeof confirmed === 'string' ? confirmed.slice(0, 120) : null, counts.input ?? 0, counts.cached ?? 0,
      (counts.write5m ?? 0) + (counts.write1h ?? 0), counts.output ?? 0, chargeId);
    if (changes !== 1) throw new Error('Reserva ausente ou já liquidada.');
    return cost / USD;
  }

  // Google does not bill a request it rejected with an HTTP error.
  release(chargeId) {
    const { changes } = this.#db.prepare('DELETE FROM charges WHERE id=? AND held>0 AND spent=0').run(chargeId);
    if (changes !== 1) throw new Error('Reserva ausente ou já liquidada.');
  }

  // Spend per batch across all accounts and months, for the queue view.
  batchTotals() {
    return Object.fromEntries(this.#db.prepare('SELECT batch, sum(spent) spent, sum(held) held FROM charges GROUP BY batch').all()
      .map(r => [r.batch, { spent: r.spent / USD, reserved: r.held / USD }]));
  }

  summary(batchId) {
    const now = new Date(this.#now());
    const month = this.#month();
    const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const known = this.list();
    const ids = new Set([...known.map(a => a.id),
      ...this.#db.prepare('SELECT DISTINCT account FROM charges WHERE month=?').all(month).map(r => r.account)]);
    const accounts = [...ids].sort().map(id => {
      const a = known.find(k => k.id === id);
      const b = this.#balance(id, month);
      const projects = this.#db.prepare(`
        SELECT project, sum(spent) spent, sum(held) held FROM charges WHERE account=? AND month=?
        GROUP BY project ORDER BY spent DESC, project
      `).all(id, month).map(p => ({ project: p.project, spent: p.spent / USD, reserved: p.held / USD }));
      return { id, model: a?.model ?? null, project: a?.project ?? null, region: a?.region ?? null, removed: !a,
        limit: b.monthly / USD, spent: b.spent / USD, reserved: b.held / USD, available: b.available / USD,
        forecast: b.spent / USD * days / now.getUTCDate(), projects };
    });
    const batch = batchId ? this.#db.prepare(
      'SELECT coalesce(sum(spent),0) spent, coalesce(sum(held),0) held FROM charges WHERE batch=?'
    ).get(batchId) : undefined;
    return { month, accounts, spent: accounts.reduce((s, a) => s + a.spent, 0),
      reserved: accounts.reduce((s, a) => s + a.reserved, 0),
      ...(batch && { batchSpent: batch.spent / USD, batchReserved: batch.held / USD }) };
  }
}

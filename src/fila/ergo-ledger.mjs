// Amazon Ergo Global, public USD rates per million tokens, before credits.
// https://aws.amazon.com/products/ergo/pricing/
// All arithmetic and SQLite values are in nanodollars, including cache reads.
import { mkdirSync, openSync, closeSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const USD = 1_000_000_000;
const RATES = { fresh: 1000, read: 30, write: 1250, output: 3000 };
const MAX_INPUT = 1_048_576;
export const MAX_OUTPUT = 8192;
// Ergo doesn't implement CountTokens. Reserve for the entire context at the
// costliest input rate plus maximum output, rounded upwards to the next nickel.
const HOLD = Math.ceil((MAX_INPUT * RATES.write + MAX_OUTPUT * RATES.output) / (USD / 20)) * (USD / 20);
export const RESERVATION_USD = HOLD / USD;

export function limitNano(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000 ||
      Math.round(value * 100) / 100 !== value) {
    throw new Error('O teto em dólares precisa ser um valor de 0 a 1.000.000 com até duas casas decimais.');
  }
  return Math.round(value * USD);
}

// The Responses API includes cache reads and writes in input_tokens. It
// likewise includes reasoning in output_tokens. Never count those twice.
// https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
function measured(usage) {
  const { input_tokens: input, output_tokens: output, input_tokens_details: detail } = usage ?? {};
  const { cached_tokens: read, cache_write_tokens: write } = detail ?? {};
  if (![input, output, read, write].every(n => Number.isSafeInteger(n) && n >= 0) ||
      input < 1 || input > MAX_INPUT || output > MAX_OUTPUT || read + write > input) {
    throw new Error('Medição incompleta do Ergo. A reserva foi mantida.');
  }
  const fresh = input - read - write;
  const cost = fresh * RATES.fresh + read * RATES.read + write * RATES.write + output * RATES.output;
  return { cost, fresh, read, write, output };
}

export class BudgetError extends Error {}

export class Ledger {
  #db;
  #now;

  constructor(home, { now = Date.now } = {}) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'ergo.sqlite');
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    this.#now = now;
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS limits (
        id INTEGER PRIMARY KEY CHECK(id=1), monthly INTEGER NOT NULL, per_batch INTEGER NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO limits VALUES (1, 50000000000, 10000000000);
      CREATE TABLE IF NOT EXISTS charges (
        id INTEGER PRIMARY KEY, started TEXT NOT NULL, month TEXT NOT NULL, batch TEXT NOT NULL,
        project TEXT NOT NULL, held INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0,
        fresh INTEGER, read INTEGER, written INTEGER, output INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS charges_month ON charges(month);
      CREATE INDEX IF NOT EXISTS charges_batch ON charges(batch);
    `);
  }

  close() {
    this.#db.close();
  }

  setLimits(monthlyUsd, batchUsd) {
    this.#db.prepare('UPDATE limits SET monthly=?, per_batch=? WHERE id=1')
      .run(limitNano(monthlyUsd), limitNano(batchUsd));
    return this.summary();
  }

  #balances(month, batchId) {
    // The month follows dispatch time (UTC), but a batch cannot renew its
    // allowance by resuming in a subsequent month or changing workers.
    const { monthly, per_batch: perBatch } = this.#db.prepare('SELECT * FROM limits WHERE id=1').get();
    const { spent, held } = this.#db.prepare(
      'SELECT coalesce(sum(spent),0) spent, coalesce(sum(held),0) held FROM charges WHERE month=?'
    ).get(month);
    const { spent: batchSpent, held: batchHeld } = this.#db.prepare(
      'SELECT coalesce(sum(spent),0) spent, coalesce(sum(held),0) held FROM charges WHERE batch=?'
    ).get(batchId ?? null);
    return {
      monthly, spent, held, available: Math.max(0, monthly - spent - held),
      perBatch, batchSpent, batchHeld, batchAvailable: Math.max(0, perBatch - batchSpent - batchHeld),
    };
  }

  summary(batchId) {
    const now = new Date(this.#now());
    const month = now.toISOString().slice(0, 7);
    const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const b = this.#balances(month, batchId);
    const projects = this.#db.prepare(`
      SELECT project, sum(spent) spent, sum(held) held FROM charges
      WHERE month=? GROUP BY project ORDER BY spent DESC, project
    `).all(month).map(p => ({ project: p.project, spent: p.spent / USD, reserved: p.held / USD }));
    return {
      month, spent: b.spent / USD, reserved: b.held / USD, available: b.available / USD, limit: b.monthly / USD,
      batchLimit: b.perBatch / USD, batchSpent: b.batchSpent / USD, batchReserved: b.batchHeld / USD,
      batchAvailable: b.batchAvailable / USD, forecast: b.spent / USD * days / now.getUTCDate(), projects,
    };
  }

  // Conversations share the monthly ceiling. Only queue jobs have a batch cap.
  reserveHermes() {
    return this.#reserve('hermes', 'Hermes · conversas', false);
  }

  releaseRejected(id) {
    const { changes } = this.#db.prepare(
      "DELETE FROM charges WHERE batch='hermes' AND held=? AND id=? AND spent=0"
    ).run(HOLD, id);
    if (changes !== 1) throw new Error('Reserva do Hermes inexistente ou já liquidada.');
  }

  // Count pre-installation usage once. Hermes stores fresh, cached and written tokens separately.
  importHermes(month, counts) {
    const started = new Date(this.#now()).toISOString();
    if (started.slice(0, 7) !== month) throw new Error('O mês mudou. Refaça a instalação.');
    const { fresh, read, write, output } = counts;
    const cost = fresh * RATES.fresh + read * RATES.read + write * RATES.write + output * RATES.output;
    if (![fresh, read, write, output, cost].every(n => Number.isSafeInteger(n) && n >= 0))
      throw new Error('Histórico de consumo do Hermes inválido.');
    const { changes } = this.#db.prepare(`
      INSERT INTO charges(started,month,batch,project,held,spent,fresh,read,written,output)
      SELECT ?,?, 'hermes-history','Hermes · estimativa anterior à integração',0,?,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM charges WHERE batch IN ('hermes-history','hermes'))
    `).run(started, month, cost, fresh, read, write, output);
    return changes ? cost / USD : 0;
  }

  reserve(batchId, project) {
    return this.#reserve(batchId, project, true);
  }

  #reserve(batchId, project, isBatch) {
    if (typeof batchId !== 'string' || !batchId.trim() || typeof project !== 'string' || !project.trim()) {
      throw new BudgetError('Informe o lote e o projeto para reservar o custo do Ergo.');
    }
    // Acquire the write lock before checking either cap, even across processes.
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const started = new Date(this.#now()).toISOString();
      const month = started.slice(0, 7);
      const b = this.#balances(month, batchId);
      if (b.available < HOLD) throw new BudgetError('Saldo mensal insuficiente para reservar outra chamada do Ergo.');
      if (isBatch && b.batchAvailable < HOLD) throw new BudgetError('Saldo do lote insuficiente para reservar outra chamada do Ergo.');
      const { lastInsertRowid } = this.#db.prepare(
        'INSERT INTO charges(started,month,batch,project,held) VALUES (?,?,?,?,?)'
      ).run(started, month, batchId, project, HOLD);
      this.#db.exec('COMMIT');
      return lastInsertRowid;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  settle(id, usage) {
    const m = measured(usage);
    const { changes } = this.#db.prepare(`
      UPDATE charges SET held=0,spent=?,fresh=?,read=?,written=?,output=? WHERE id=? AND held=?
    `).run(m.cost, m.fresh, m.read, m.write, m.output, id, HOLD);
    if (changes !== 1) throw new Error('Reserva ausente ou já liquidada.');
    return m.cost / USD;
  }
}

import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { telegramBridge, telegramConfig, prepareTelegram } from '../src/fila/telegram.mjs';
// server.mjs needs node:sqlite, which only exists without a flag from Node 22.13 on: older versions skip this file.
const sqlite = await import('node:sqlite').then(() => true, () => false);
const test = sqlite ? nodeTest : nodeTest.skip;
const { start } = sqlite ? await import('../src/fila/server.mjs') : {};

const cfg = { owner: '12345', token: 'f'.repeat(64) };
function draft() {
  return { title: 'Conferir arquivos', profile: 'principal', project: process.cwd(), ergo: false,
    steps: [{ title: 'Ler', prompt: 'Leia o manual.', mode: 'read', prefer: 'codex' }] };
}

function scratch(t) {
  const home = fs.mkdtempSync(path.join(tmpdir(), 'rodizio-telegram-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  return home;
}

function sample() {
  let now = 1000;
  const calls = [];
  const id = '0123401234012340';
  const b = { ...draft(), id, status: 'draft', base: '1234' };
  const state = { accounts: [{ id: 'codex', email: 'private@example.org', name: 'Codex', windows: [], reason: 'Livre' }],
    batches: [b], ergo: { limit: 50, batchLimit: 10, spent: 5, reserved: 3, available: 42, enabled: true, projects: [] } };
  const queue = { action: a => calls.push(a), view: () => state };
  const handler = telegramBridge(cfg, queue, { now: () => now });
  const run = (command, args = id, owner = cfg.owner) => handler.command({ owner, command, args });
  const review = () => run('rver').split('/raprovar ')[1].split('\n')[0];
  return { state, run, id, review, calls, b, later: () => { now += 300000; } };
}

test('Telegram desativado não lê credenciais nem envia mensagens', async t => {
  const home = scratch(t);
  assert.equal(telegramConfig(home), null);
  const handler = telegramBridge(null, {}, { getBot: () => { throw new Error('indevido'); } });
  assert.equal(handler.authorized(cfg.token), false);
  await handler.notify({ id: 'x', status: 'draft' });
  fs.mkdirSync(path.join(home, '.hermes'));
  fs.writeFileSync(path.join(home, '.hermes/.env'), 'TELEGRAM_ALLOWED_USERS=1,2\n');
  assert.throws(() => prepareTelegram(home, home), /usuário permitido/);
  const file = path.join(home, 'telegram.json');
  fs.writeFileSync(file, JSON.stringify(cfg));
  fs.chmodSync(file, 0o644);
  assert.equal(telegramConfig(home), null);
});

test('Telegram · recusa identidade diferente, desafio vencido, errado, repetido ou desatualizado', () => {
  const { run, calls, review, later, state, b, id } = sample();
  assert.match(run('rver', id, '1'), /não autorizado/);
  assert.equal(run('rstatus', '').includes('@'), false);
  assert.match(run('rgastos',''), /42,00/);
  assert.match(run('rfila',''), /Conferir arquivos/);
  let args = review();
  assert.match(run('raprovar', args, '123'), /não autorizado/);
  later();
  assert.match(run('raprovar', args), /Reveja/);
  args = review();
  state.ergo.limit++;
  assert.match(run('raprovar', args), /Reveja/);
  args = review();
  state.accounts[0].email = 'other@example.org';
  assert.match(run('raprovar', args), /Reveja/);
  args = review();
  b.steps[0].mode = 'write';
  assert.match(run('raprovar', args), /Reveja/);
  args = review();
  assert.match(run('raprovar', id + ' wrong'), /Reveja/);
  assert.match(run('raprovar', args), /Reveja/);
  assert.equal(calls.length, 0);
  args = review();
  assert.match(run('raprovar', args), /aprovado/);
  assert.match(run('raprovar', args), /Reveja/);
  assert.deepEqual(calls, [{ action:'approve', id, profile: 'principal', ergo: false, preferences: ['codex'] }]);
  assert.match(run('rdescartar', review()), /descartado/);
  assert.equal(calls[1].action, 'cancel');
  b.steps[0].prompt = 'a'.repeat(4000);
  assert.doesNotMatch(run('rver'), /raprovar/);
});

test('Avisos de rascunho, espera, conclusão e falha omitem dados do projeto', async () => {
  const sent = [];
  const events = [];
  const handler = telegramBridge(cfg, { event: m => events.push(m) }, {
    getBot: () => 'dummy',
    fetchImpl: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return Response.json({ ok: sent.length !== 4 });
    }
  });
  for (const status of ['draft', 'running', 'waiting', 'paused', 'done'])
    await handler.notify({ id: 'abc', status, title: 'privado', reason: 'segredo' });
  assert.equal(sent.length, 4);
  assert.equal(events.length, 1);
  for (const msg of sent) {
    assert.equal(msg.chat_id, cfg.owner);
    assert.equal(msg.protect_content, true);
    assert.doesNotMatch(msg.text, /privado|segredo/);
  }
});

test('API real aceita apenas credencial do plugin fora do navegador. Aprovação simulada não executa.', async t => {
  const home = scratch(t);
  const meters = { view: () => [{ id: 'codex', provider: 'codex', state: 'unknown' }], profileDir: () => home };
  fs.writeFileSync(path.join(home, 'telegram.json'), JSON.stringify(cfg), { mode: 0o600 });
  const service = await start({ home, auto: false, meters, notify: () => {} });
  t.after(() => service.close());
  service.queue.onBatch = () => {};
  const { id } = service.queue.draft(draft());
  const host = 'http://127.0.0.1:' + service.config.port;
  const send = (command, args, headers) => fetch(host + '/api/telegram', {
    method:'POST', headers: { 'content-type':'application/json', 'x-rodizio-telegram': cfg.token, ...headers },
    body: JSON.stringify({ owner: cfg.owner, command, args })
  });
  assert.equal((await send('rver', id, { origin:host })).status, 403);
  assert.equal((await send('rver', id, { 'x-rodizio-telegram': service.config.token })).status, 403);
  const { text } = await (await send('rver', id)).json();
  assert.match(text,/Leia o manual/);
  const approval = text.split('/raprovar ')[1].split('\n')[0];
  assert.match((await (await send('raprovar', approval)).json()).text,/Lote aprovado/);
  const b = service.queue.view().batches[0];
  assert.equal(b.status, 'queued');
  assert.equal(b.ergo, false);
  assert.equal(b.steps[0].attempts, 0);
});

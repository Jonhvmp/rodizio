import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import net from 'node:net';
// node:sqlite only exists without a flag from Node 22.13 on: older versions skip this file.
const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
const test = DatabaseSync ? nodeTest : nodeTest.skip;
const { Ledger } = DatabaseSync ? await import('../src/fila/ergo.mjs') : {};
const { prepareHermes, probeHermes, removeHermes, serveHermes, hermesSetting } = DatabaseSync ? await import('../src/fila/hermes.mjs') : {};

function dirs(t) {
  const base = fs.mkdtempSync(join(tmpdir(), 'rodizio-hermes-'));
  const home = join(base, '.rodizio-fila');
  const hermes = join(base, '.hermes');
  const source = join(home, 'app/skills/rodizio');
  const env = join(hermes, '.env');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(join(source, 'SKILL.md'), '# Rodízio');
  fs.mkdirSync(hermes);
  const original = '# intacto\nAWS_BEARER_TOKEN_BEDROCK=chave-de-teste\n';
  fs.writeFileSync(env, original);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, home, hermes, env, original };
}

test('Orçamento mensal do Hermes e lotes, sem renovar o teto do lote', t => {
  const { home } = dirs(t);
  let now = Date.parse('2026-12-31T23:59:00Z');
  const ledger = new Ledger(home, { now: () => now });
  t.after(() => ledger.close());
  const tokens = { fresh: 1000, read: 1000, write: 1000, output: 1000 };
  assert.equal(ledger.importHermes('2026-12', tokens), 0.00528);
  assert.equal(ledger.importHermes('2026-12', tokens), 0);
  ledger.setLimits(2, 0);
  const id = ledger.reserveHermes();
  assert.throws(() => ledger.reserve('job', 'proj'), /mensal/);
  ledger.releaseRejected(id);
  assert.throws(() => ledger.releaseRejected(id));
  assert.throws(() => ledger.reserve('job', 'proj'), /lote/);
  const hold = ledger.reserveHermes();
  now += 61000;
  assert.equal(ledger.summary().available, 2);
  assert.equal(ledger.importHermes('2027-01', tokens), 0);
  ledger.settle(hold, { input_tokens: 1, output_tokens: 2, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } });
  assert.equal(ledger.summary().spent, 0);
});

test('Instalação preserva o .env, importa o mês só uma vez e testa o caminho TLS', async t => {
  const { base, home, hermes, env, original } = dirs(t);
  const db = new DatabaseSync(join(hermes, 'state.db'));
  db.exec(`CREATE TABLE sessions(model, billing_provider, started_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens);
    INSERT INTO sessions VALUES ('global.amazon.ergo-1.0','bedrock',unixepoch(),1000,1000,1000,1000),
    ('global.amazon.ergo-1.0','bedrock',0,1000,1000,1000,1000),
    ('other','bedrock',unixepoch(),1000,1000,1000,1000)`);
  db.close();
  const reservePort = net.createServer();
  await new Promise(r => reservePort.listen(0, '127.0.0.1', r));
  const { port } = reservePort.address();
  await new Promise(r => reservePort.close(r));
  const activate = prepareHermes(home, { base, port });
  assert.equal(fs.readFileSync(env, 'utf8'), original);
  const ledger = new Ledger(home);
  let enabled = true;
  let calls = 0;
  const listener = await serveHermes(home, ledger, () => enabled, {
    secret: 'chave-de-teste',
    fetchImpl: async () => {
      calls++;
      assert.equal(ledger.summary().reserved, 1.35);
      return Response.json({ usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } });
    }
  });
  t.after(async () => {
    await new Promise(r => listener.close(r));
    ledger.close();
  });
  assert.equal((await activate()).spent, 0.00528);
  assert.equal(await probeHermes(home), port);
  assert.equal(fs.statSync(env).mode & 0o777, 0o600);
  const data = fs.readFileSync(env, 'utf8');
  assert.ok(data.includes('AWS_ENDPOINT_URL_BEDROCK_RUNTIME=https://127.0.0.1:' + port));
  assert.ok(data.startsWith(original));
  assert.ok(fs.existsSync(join(hermes, 'skills/rodizio/SKILL.md')));
  const request = key => new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port, method: 'POST', agent: false,
      path: '/model/global.amazon.ergo-1.0/converse',
      ca: fs.readFileSync(join(home, 'bedrock-ca.pem')),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }
    }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(JSON.stringify({ messages: [{ role: 'user', content: [{ text: 'teste' }] }] }));
  });
  assert.equal(await request('incorreta'), 403);
  assert.equal(await request('chave-de-teste'), 200);
  assert.equal(ledger.summary().spent, 0.00541);
  assert.equal(ledger.summary().reserved, 0);
  enabled = false;
  assert.equal(await request('chave-de-teste'), 403);
  enabled = true;
  ledger.setLimits(1, 10);
  assert.equal(await request('chave-de-teste'), 403);
  assert.equal(calls, 1);
  assert.equal((await prepareHermes(home, { base })()).spent, 0.00541);
  assert.equal(fs.readFileSync(env,'utf8'), data);
  removeHermes(home, { base });
  assert.equal(fs.readFileSync(env, 'utf8'), original);
  assert.equal(hermesSetting(home), null);
  assert.equal(fs.existsSync(join(hermes, 'skills/rodizio')), false);
});

test('O instalador não substitui outro endpoint AWS nem outra skill', t => {
  const { home, hermes, base, env } = dirs(t);
  fs.mkdirSync(join(hermes, 'skills/rodizio'), { recursive: true });
  assert.throws(() => prepareHermes(home, { base }), /skill/);
  fs.appendFileSync(env, 'AWS_ENDPOINT_URL_BEDROCK_RUNTIME=https://servidor.local\n');
  assert.throws(() => prepareHermes(home, { base }), /endpoint/);
  assert.equal(hermesSetting(home), null);
});

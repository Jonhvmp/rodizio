import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { tmpdir, homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
// node:sqlite only exists without a flag from Node 22.13 on: older versions skip this file.
const sqlite = await import('node:sqlite').then(() => true, () => false);
const test = sqlite ? nodeTest : nodeTest.skip;
const { start } = sqlite ? await import('../src/fila/server.mjs') : {};
const { Ledger } = sqlite ? await import('../src/fila/ergo.mjs') : {};
const { prepareHermes, serveHermes } = sqlite ? await import('../src/fila/hermes.mjs') : {};

test('Hermes real resolve /rodizio, usa AWS simulada e envia lote pelo terminal sem executar', {
  skip: process.env.RODIZIO_HERMES_E2E !== '1', timeout: 60000
}, async t => {
  const installed = path.join(homedir(), '.hermes');
  const checkout = fs.realpathSync(path.join(installed, 'hermes-agent'));
  const key = createHash('sha256').update(checkout).digest('hex').slice(0, 16);
  const facts = JSON.parse(fs.readFileSync(path.join(installed, 'installs', key, 'facts.json'), 'utf8'));
  const python = path.join(facts.packages.venv.environment, 'bin/python');
  const base = fs.mkdtempSync(path.join(tmpdir(), 'rodizio-hermes-e2e-'));
  const profile = path.join(base, '.hermes');
  const home = path.join(base, '.rodizio-fila');
  fs.mkdirSync(profile);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(profile, '.env'), 'AWS_BEARER_TOKEN_BEDROCK=local-test\n');
  fs.symlinkSync(process.cwd(), path.join(home, 'app'));
  fs.mkdirSync(path.join(base, '.local/bin'), { recursive: true });
  fs.symlinkSync(path.resolve('bin/rodizio-fila'), path.join(base, '.local/bin/rodizio'));
  const meters = { view: () => [{ id: 'codex', provider: 'codex', state: 'unknown' }], profileDir: () => base };
  const service = await start({ home, meters, auto: false });
  const ledger = new Ledger(home);
  let listener;
  t.after(async () => {
    if (listener) await new Promise(r => listener.close(r));
    ledger.close();
    await service.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const probe = net.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise(r => probe.close(r));
  const activate = prepareHermes(home, { base, port });
  let calls = 0;
  listener = await serveHermes(home, ledger, () => true, {
    secret: 'local-test', fetchImpl: async (_url, { body }) => {
      calls++;
      assert.match(body, /rodizio lote/);
      return Response.json({
        output: { message: { role: 'assistant', content: [{ text: 'Simulado' }] } },
        stopReason: 'end_turn', metrics: { latencyMs: 1 },
        usage: { inputTokens: 1100, outputTokens: 12, totalTokens: 1112 }
      });
    }
  });
  await activate();
  const { stdout } = await promisify(execFile)(python, ['-B', path.resolve('hermes/tests/smoke_fila.py')], {
    cwd: base, timeout: 35000,
    env: { HOME: base, HERMES_HOME: profile, PATH: process.env.PATH, PYTHONPATH: checkout,
      TEST_PORT: String(port), TEST_PROJECT: process.cwd(), LANG: 'C.UTF-8', AWS_EC2_METADATA_DISABLED: 'true' }
  });
  assert.match(stdout, /Hermes \+ Rodízio OK/);
  const state = service.queue.view();
  assert.equal(calls, 1);
  assert.equal(state.ergo.spent, 0.001136);
  assert.equal(state.batches.length, 1);
  assert.equal(state.batches[0].status, 'draft');
  assert.equal(state.batches[0].codexProfile, 'codex');
  assert.equal(state.batches[0].ergo, false);
});

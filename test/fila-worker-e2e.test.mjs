// Local opt-in: RODIZIO_E2E=1 node --test test/fila-worker-e2e.test.mjs
// Requires the installed Codex CLI, delegar.sh and bwrap. Only loopback is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const [major, minor] = process.versions.node.split('.').map(Number);
const enabled = process.env.RODIZIO_E2E === '1' && process.platform === 'linux' &&
  (major > 22 || major === 22 && minor >= 13);

function mockStream(id, item) {
  const usage = {
    input_tokens: 50, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 2 },
    output_tokens: 8, total_tokens: 58,
  };
  const tool = item.type === 'function_call';
  const initial = tool ? { ...item, arguments: '' } : { ...item, status: 'in_progress', content: [] };
  const events = [
    { type: 'response.created', response: { id, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: initial },
  ];
  if (!tool) events.push({
    type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text,
  });
  events.push(
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage } },
  );
  return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('Ergo · Codex real em bwrap, shell de leitura e Bedrock simulado', { skip: !enabled }, async t => {
  const { Ledger, startErgoProxy, RESERVATION_USD } = await import('../src/fila/ergo.mjs');
  const { createWorker } = await import('../src/fila/workers.mjs');
  const home = mkdtempSync(join(tmpdir(), 'rodizio-worker-e2e-'));
  const ledger = new Ledger(home);
  t.after(() => {
    ledger.close();
    rmSync(home, { recursive: true, force: true });
  });
  const dir = join(home, 'project'), out = join(home, 'out');
  mkdirSync(dir);
  mkdirSync(out);
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args]);
  git('init', '-q');
  git('-c', 'user.name=Teste', '-c', 'user.email=teste@example.org', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-m', 'init');

  const calls = [];
  const apiKey = 'fake-bedrock-e2e';
  const fetchImpl = async (_, { headers, body }) => {
    const { input } = JSON.parse(body);
    calls.push({ balance: ledger.summary('lote'), auth: headers.authorization === 'Bearer ' + apiKey });
    if (calls.length === 1) {
      // Never echo values. Success requires the delegated command to see
      // neither secret, the isolated Git checkout, and a read-only mount.
      const cmd = 'test -z "$AWS_BEARER_TOKEN_BEDROCK" && test -z "$RODIZIO_ERGO_TOKEN" && ' +
        'test ! -w /project && git rev-parse --show-toplevel && echo ISOLADO';
      return mockStream('resp_1', {
        type: 'function_call', id: 'fc_1', call_id: 'req_1', name: 'exec_command', arguments: JSON.stringify({ cmd }),
      });
    }
    calls.at(-1).output = input.find(m => m.type === 'function_call_output' && m.call_id === 'req_1')?.output;
    return mockStream('resp_2', {
      type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Pronto.' }],
    });
  };
  const worker = createWorker({
    meters: { profileDir: () => '' }, ledger,
    openProxy: args => startErgoProxy({ ...args, apiKey, fetchImpl }),
  });
  const step = { title: 'Leitura', mode: 'read', prompt: 'Confira o projeto.', attempts: 1 };
  const signal = AbortSignal.timeout(30_000);
  let host;
  if (process.env.RODIZIO_SYSTEMD_TEST === '1') {
    const { openUnit } = await import('../src/fila/unit.mjs');
    host = openUnit('light',signal,{lock:join(home,'suite.lock'),parent:null});
    t.after(()=>host.close());
    await host.ready;
  }
  const result = await worker({
    batch: { id: 'lote', project: 'teste', dir, steps: [step] }, step, agent: 'ergo', out,
    signal, host,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.error, undefined);
  assert.equal(readFileSync(result.report, 'utf8').trim(), 'Pronto.');
  assert.equal(calls.length, 2);
  assert.match(calls[1].output, /\/project\nISOLADO/);
  for (const c of calls) {
    assert.ok(c.auth);
    assert.equal(c.balance.batchReserved, RESERVATION_USD);
  }
  assert.equal(calls[1].balance.batchSpent, 0.0000551);
  assert.equal(ledger.summary('lote').batchSpent, 0.0001102);
  assert.equal(ledger.summary().reserved, 0);
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const [major, minor] = process.versions.node.split('.').map(Number);
const supported = major > 22 || (major === 22 && minor >= 13);
const { Ledger, RESERVATION_USD, ERGO_MODEL, startErgoProxy } = supported ? await import('../src/fila/ergo.mjs') : {};
const usage = { input_tokens: 500, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
  output_tokens: 100, output_tokens_details: { reasoning_tokens: 45 } };
const usd = 0.000631;

function check(name, fn) {
  test('Ergo · ' + name, { skip: !supported }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'rodizio-ergo-'));
    let time = Date.parse('2026-12-31T23:59:59Z');
    const open = () => new Ledger(home, { now: () => time });
    const ledger = open();
    const proxies = [];
    t.after(async () => {
      for (const p of proxies) await p.close();
      ledger.close();
      rmSync(home, { recursive: true, force: true });
    });
    const proxy = async (fetchImpl, signal) => {
      const p = await startErgoProxy({ ledger, batchId: 'A', project: 'projeto', apiKey: 'bedrock-falso', fetchImpl, signal });
      proxies.push(p);
      return p;
    };
    await fn({ ledger, proxy, open, advance: () => time += 2000 });
  });
}

function call(p, body = {}, headers = {}) {
  return fetch(p.baseUrl + '/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + p.token, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: ERGO_MODEL, input: 'teste', ...body }),
  });
}

check('teto por lote, limites persistentes e reserva sem duplicidade', ({ ledger, open }) => {
  assert.equal(ledger.summary().limit, 50);
  assert.equal(ledger.summary().batchLimit, 10);
  assert.equal(RESERVATION_USD, 1.35);
  ledger.setLimits(5, 1.35);
  for (const invalid of [1.235, NaN, Infinity, -1, '5.00', undefined]) {
    assert.throws(() => ledger.setLimits(invalid, 10));
  }
  const id = ledger.reserve('A', 'alfa');
  const other = open();
  try {
    assert.equal(other.summary().limit, 5);
    assert.equal(other.summary('A').batchAvailable, 0);
    assert.throws(() => other.reserve('A', 'outro projeto'), /lote/);
    assert.equal(other.settle(id, usage), usd);
    assert.throws(() => ledger.settle(id, usage), /liquidada/);
    assert.deepEqual(ledger.summary().projects, [{ project: 'alfa', spent: usd, reserved: 0 }]);
    assert.equal(ledger.summary('A').batchAvailable, 1.349369);
  } finally {
    other.close();
  }
});

check('o teto mensal renova em UTC e o lote não renova com ele', ({ ledger, advance }) => {
  ledger.setLimits(1.35, 1.35);
  const id = ledger.reserve('A', 'projeto');
  assert.throws(() => ledger.reserve('B', 'projeto'), /mensal/);
  advance();
  assert.equal(ledger.summary().month, '2027-01');
  assert.equal(ledger.summary().reserved, 0);
  assert.throws(() => ledger.reserve('A', 'projeto'), /lote/);
  ledger.reserve('B', 'projeto');
  ledger.settle(id, usage);
  assert.equal(ledger.summary('A').batchSpent, usd);
  assert.equal(ledger.summary().spent, 0);
});

check('o máximo de escrita em cache e de saída cabe na reserva', ({ ledger }) => {
  const id = ledger.reserve('A', 'projeto');
  for (const u of [{}, { ...usage, input_tokens: 10 }, { ...usage, output_tokens: -2 },
    { ...usage, output_tokens: 8193 }, { ...usage, input_tokens_details: { cached_tokens: 300 } }]) {
    assert.throws(() => ledger.settle(id, u), /reserva/);
    assert.equal(ledger.summary().reserved, 1.35);
  }
  const max = { input_tokens: 1_048_576, output_tokens: 8192, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 1_048_576 } };
  assert.equal(ledger.settle(id, max), 1.335296);
});

check('só aceita o cliente local, o modelo e as ferramentas autorizadas', async ({ proxy, ledger }) => {
  let calls = 0;
  const p = await proxy(async (url, { headers, body, redirect }) => {
    calls++;
    assert.equal(url, 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1/responses');
    assert.equal(redirect, 'error');
    assert.equal(headers.authorization, 'Bearer bedrock-falso');
    assert.equal(headers.cookie, undefined);
    assert.equal(ledger.summary('A').reserved, 1.35);
    const payload = JSON.parse(body);
    assert.equal(payload.max_output_tokens, 8192);
    assert.equal(payload.store, false);
    assert.equal(payload.service_tier, undefined);
    assert.deepEqual(payload.reasoning, { effort: 'medium' });
    return Response.json({ usage });
  });
  assert.equal((await call(p, {}, { authorization: 'Bearer errado' })).status, 403);
  assert.equal((await call(p, {}, { origin: 'https://example.org' })).status, 403);
  assert.equal((await call(p, { model: 'outro' })).status, 400);
  assert.equal((await call(p, { tools: [{ type: 'web_search' }] })).status, 400);
  assert.equal((await call(p, { tools: [{ type: 'namespace', tools: [{ type: 'web_search' }] }] })).status, 400);
  assert.equal(calls, 0);
  const r = await call(p, { max_output_tokens: 50000, store: true, service_tier: 'priority' }, { cookie: 'nunca' });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).usage, usage);
  assert.equal(ledger.summary('A').spent, usd);
  assert.equal(ledger.summary('A').reserved, 0);
  assert.equal(p.error, null);
});

check('resposta SSE fragmentada cobra uma vez no evento final', async ({ ledger, proxy }) => {
  const data = 'data: {"type":"response.created"}\r\n\r\nevent: response.completed\r\ndata: ' +
    JSON.stringify({ type: 'response.completed', response: { usage } }) + '\r\n\r\ndata: [DONE]\n\n';
  const p = await proxy(async () => new Response(new ReadableStream({
    start(c) {
      for (const byte of Buffer.from(data)) c.enqueue(Uint8Array.of(byte));
      c.close();
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }));
  assert.match(await (await call(p, { stream: true })).text(), /response.completed/);
  assert.equal(ledger.summary().spent, usd);
  assert.equal(ledger.summary().reserved, 0);
  assert.equal(p.error, null);
});

check('chamadas simultâneas disputam o saldo antes de sair para a AWS', async ({ ledger, proxy }) => {
  ledger.setLimits(1.35, 10);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const a = await proxy(async () => {
    started.resolve();
    await finish.promise;
    return Response.json({ usage });
  });
  let charged = false;
  const b = await proxy(async () => { charged = true; return Response.json({ usage }); });
  const first = call(a);
  await started.promise;
  try {
    assert.equal((await call(b)).status, 402);
    assert.match(b.error, /mensal/);
    assert.equal(charged, false);
  } finally {
    finish.resolve();
  }
  assert.equal((await first).status, 200);
  assert.equal(ledger.summary().spent, usd);
});

check('falha de rede conserva a reserva, esconde segredos e bloqueia repetição', async ({ ledger, proxy, open }) => {
  let calls = 0;
  const p = await proxy(async () => { calls++; throw new Error('bedrock-falso'); });
  const r = await call(p);
  assert.equal(r.status, 424);
  assert.doesNotMatch(await r.text(), /bedrock-falso/);
  assert.match(p.error, /reserva/);
  assert.equal((await call(p)).status, 409);
  assert.equal(calls, 1);
  await p.close();
  const reopened = open();
  try {
    assert.equal(reopened.summary('A').reserved, 1.35);
    assert.equal(reopened.summary().spent, 0);
  } finally {
    reopened.close();
  }
  assert.equal(ledger.summary().available, 48.65);
});

check('cancelar durante a chamada conserva a reserva sem bloquear o encerramento', async ({ ledger, proxy }) => {
  const cancel = new AbortController();
  const started = Promise.withResolvers();
  const p = await proxy(async (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started.resolve();
  }), cancel.signal);
  const pending = call(p).catch(() => null);
  await started.promise;
  cancel.abort();
  await p.close();
  await pending;
  assert.equal(ledger.summary('A').batchReserved, 1.35);
});

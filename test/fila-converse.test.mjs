import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { crc32 } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// node:sqlite only exists without a flag from Node 22.13 on: older versions skip this file.
const sqlite = await import('node:sqlite').then(() => true, () => false);
const test = sqlite ? nodeTest : nodeTest.skip;
const { BudgetError, Ledger } = sqlite ? await import('../src/fila/ergo-ledger.mjs') : {};
const { handleConverse } = sqlite ? await import('../src/fila/converse.mjs') : {};

const route = '/model/global.amazon.ergo-1.0/converse';
const prompt = { messages: [{ role: 'user', content: [{ text: 'Teste' }] }] };
const usage = { inputTokens: 13, outputTokens: 5, totalTokens: 18 };
const expected = { input_tokens: 13, output_tokens: 5, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } };
const media = 'application/vnd.amazon.eventstream';

function frame(type, body, messageType = 'event') {
  const headers = Buffer.concat(Object.entries({
    ':message-type': messageType, ':event-type': type, ':content-type': 'application/json'
  }).map(([key, value]) => Buffer.concat([
    Buffer.from([key.length]), Buffer.from(key), Buffer.from([7, 0, value.length]), Buffer.from(value)
  ])));
  const payload = Buffer.from(JSON.stringify(body));
  const bytes = Buffer.alloc(16 + headers.length + payload.length);
  bytes.writeUInt32BE(bytes.length);
  bytes.writeUInt32BE(headers.length, 4);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, 8)), 8);
  headers.copy(bytes, 12);
  payload.copy(bytes, 12 + headers.length);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, -4)), bytes.length - 4);
  return bytes;
}

async function endpoint(t, respond, overrides = {}) {
  const calls = [];
  const deps = {
    secret: 'segredo-local',
    enabled: () => true,
    credential: () => 'segredo-local',
    ledger: {
      reserveHermes() { calls.push('hold'); return 45; },
      settle(id, normalized) { calls.push(['settle', id, normalized]); },
      releaseRejected(id) { calls.push(['release', id]); }
    },
    fetchImpl(url, opts) { calls.push('fetch'); return respond(url, opts); },
    ...overrides
  };
  const server = createServer((req, res) => handleConverse(req, res, deps));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return {
    calls,
    request({ path = route, data = prompt, auth = 'Bearer segredo-local', method = 'POST' } = {}) {
      return fetch('http://127.0.0.1:' + server.address().port + path, {
        method, headers: { authorization: auth, 'x-amzn-bedrock-guardrailidentifier': 'abc' },
        body: method === 'GET' ? undefined : JSON.stringify(data)
      });
    }
  };
}

test('Hermes · Converse reserva antes da chamada e isola a credencial AWS', async t => {
  let upstream;
  const { calls, request } = await endpoint(t, (url, opts) => {
    upstream = { url, ...opts };
    return Response.json({ usage, output: { message: { content: [{ text: 'Pronto' }] } } });
  }, { credential: () => 'chave-remota' });
  const result = await request({ data: {
    ...prompt, inferenceConfig: { maxTokens: 25600 }, system: [{ text: 'PT' }],
    toolConfig: { tools: [{ toolSpec: { name: 'local', inputSchema: { json: { type: 'object' } } } }] }
  } });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).output.message.content[0].text, 'Pronto');
  assert.equal(upstream.url, 'https://bedrock-runtime.us-east-1.amazonaws.com' + route);
  assert.deepEqual(upstream.headers, { 'content-type': 'application/json', authorization: 'Bearer chave-remota' });
  assert.equal(upstream.redirect, 'error');
  assert.equal(JSON.parse(upstream.body).inferenceConfig.maxTokens, 8192);
  assert.deepEqual(calls, ['hold', 'fetch', ['settle', 45, expected]]);
});

test('Hermes · bloqueia autenticação incorreta, outro modelo e serviços adicionais antes da reserva', async t => {
  const { calls, request } = await endpoint(t);
  assert.equal((await request({ auth: 'Bearer segredo-outro' })).status, 403);
  for (const params of [
    { method: 'GET' }, { path: route + '?extra=1' }, { path: route.replace('global.', 'us.') },
    { data: { ...prompt, guardrailConfig: {} } }, { data: { ...prompt, serviceTier: { type: 'priority' } } },
    { data: { ...prompt, toolConfig: { tools: [{ systemTool: { name: 'remote' } }] } } },
    { data: { ...prompt, additionalModelRequestFields: { max_tokens: 20000 } } },
    { data: { ...prompt, system: [{ cachePoint: { type: 'default', ttl: '1h' } }] } },
    { data: { ...prompt, inferenceConfig: { maxTokens: -3 } } }
  ]) assert.equal((await request(params)).status, 400);
  assert.deepEqual(calls, []);
});

test('Hermes · falta de saldo, credencial ou permissão impede o envio', async t => {
  for (const options of [
    { ledger: { reserveHermes() { throw new BudgetError(); } } },
    { credential: () => undefined }, { enabled: () => false }
  ]) {
    const { calls, request } = await endpoint(t, null, options);
    assert.equal((await request()).status, 403);
    assert.deepEqual(calls, []);
  }
});

test('Hermes · libera só em rejeição inequívoca e nunca repassa segredos em erros', async t => {
  for (const [status, type, release] of [
    [403, 'AccessDeniedException', true], [400, 'ValidationException', true],
    [403, 'Unknown', false], [500, 'InternalServerException', false], [408, 'ModelTimeoutException', false],
    [424, 'ModelErrorException', false]
  ]) {
    const { calls, request } = await endpoint(t, () => new Response('segredo', {
      status, headers: { 'x-amzn-errortype': type, 'x-secret': 'segredo' }
    }));
    const response = await request();
    assert.equal(response.ok, false);
    assert.equal(response.headers.has('x-secret'), false);
    assert.doesNotMatch(await response.text(), /segredo/);
    assert.deepEqual(calls, release ? ['hold', 'fetch', ['release', 45]] : ['hold', 'fetch']);
  }
});

test('Hermes · falha de transporte ou medição duvidosa conserva a reserva mensal', async t => {
  for (const respond of [
    () => { throw new Error('chave-remota'); },
    () => Response.json({ usage: { inputTokens: 13, outputTokens: 5 } }),
    () => Response.json({ usage: { ...usage, totalTokens: 99 } }),
    () => Response.json({ usage: { ...usage, cacheReadInputTokens: 1 } }),
    () => Response.json({ usage: { ...usage, cacheReadInputTokens: 0, cacheWriteInputTokens: 3,
      cacheDetails: [{ inputTokens: 9 }] } })
  ]) {
    const { calls, request } = await endpoint(t, respond);
    const result = await request();
    assert.equal(result.ok, false);
    assert.doesNotMatch(await result.text(), /chave-remota/);
    assert.deepEqual(calls, ['hold', 'fetch']);
  }
  const { calls, request } = await endpoint(t, () => Response.json({ usage }));
  const result = await request({ data: { ...prompt, system: [{ cachePoint: { type: 'default' } }] } });
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ['hold', 'fetch']);
});

test('Hermes · o mesmo saldo do lote cobre a conversa, inclusive enquanto há reserva pendente', async t => {
  const home = mkdtempSync(join(tmpdir(), 'rodizio-converse-'));
  const ledger = new Ledger(home);
  t.after(() => { ledger.close(); rmSync(home, { recursive: true }); });
  ledger.setLimits(2, 2);
  const batch = ledger.reserve('lote', 'Projeto');
  const { request, calls } = await endpoint(t, () => Response.json({ usage }), { ledger });
  assert.equal((await request()).status, 403);
  assert.deepEqual(calls, []);
  ledger.settle(batch, expected);
  assert.equal((await request()).status, 200);
  const summary = ledger.summary();
  assert.equal(summary.spent, 0.000056);
  assert.equal(summary.reserved, 0);
  assert.equal(summary.projects.length, 2);
});

test('Hermes · ConverseStream retransmite quadros fragmentados e soma cache e entrada nova', async t => {
  const bytes = Buffer.concat([
    frame('messageStart', { role: 'assistant' }),
    frame('contentBlockDelta', { delta: { text: 'Olá' }, contentBlockIndex: 0 }),
    frame('messageStop', { stopReason: 'end_turn' }),
    frame('metadata', { usage: { ...usage, cacheReadInputTokens: 40, cacheWriteInputTokens: 7, totalTokens: 65 } })
  ]);
  const { request, calls } = await endpoint(t, () => new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
      controller.close();
    }
  }), { headers: { 'content-type': media } }));
  const result = await request({ path: route + '-stream' });
  assert.equal(result.headers.get('content-type'), media);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
  assert.deepEqual(calls, ['hold', 'fetch', ['settle', 45, {
    input_tokens: 60, output_tokens: 5, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 7 }
  }]]);
});

test('Hermes · ignora metadados duplicados, truncados, adulterados ou forjados em outros eventos', async t => {
  const last = frame('metadata', { usage });
  const corrupt = Buffer.from(last);
  corrupt[corrupt.length - 1] ^= 1;
  const badHeader = Buffer.from(last);
  badHeader[5] ^= 1;
  for (const body of [Buffer.concat([last, last]), last.subarray(0, -1), corrupt, badHeader,
    frame('contentBlockDelta', { usage }), frame('metadata', { usage }, 'exception')]) {
    const { calls, request } = await endpoint(t, () => new Response(body, { headers: { 'content-type': media } }));
    await request({ path: route + '-stream' }).then(res => res.arrayBuffer()).catch(() => {});
    assert.deepEqual(calls, ['hold', 'fetch']);
  }
});

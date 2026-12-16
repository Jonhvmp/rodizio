import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// Nothing here reaches Google: every upstream call goes to a fetch stub and the credentials are fake.
const [major, minor] = process.versions.node.split('.').map(Number);
const supported = major > 22 || (major === 22 && minor >= 13);
const linux = supported && process.platform === 'linux';
const unit = supported ? test : test.skip;
const integration = linux ? test : test.skip;
const { GcpLedger, GcpBudgetError } = supported ? await import('../src/fila/gcp-ledger.mjs') : {};
const prices = supported ? await import('../src/fila/gcp-prices.mjs') : {};
const gcp = supported ? await import('../src/fila/gcp.mjs') : {};
const cli = supported ? await import('../src/fila/gcp-cli.mjs') : {};
const planning = await import('../src/fila/plan.mjs');
const { OPUS, dispatch, gcpModel, gcpSlot, presets } = planning;

const FLASH = 'gemini-3.8-flash';
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' ≠ ' + b);

function fixture(t, time = '2026-12-31T23:59:59Z') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rodizio-gcp-'));
  let now = Date.parse(time);
  const credentials = path.join(home, 'adc.json');
  fs.writeFileSync(credentials, JSON.stringify({ type: 'authorized_user', client_id: 'id-falso',
    client_secret: 'segredo-falso', refresh_token: 'refresh-falso' }));
  const ledgers = [], proxies = [];
  const open = () => {
    const l = new GcpLedger(home, { now: () => now });
    ledgers.push(l);
    return l;
  };
  const ledger = open();
  t.after(async () => {
    for (const p of proxies) await p.close();
    for (const l of ledgers) l.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const tokens = async () => ({ token: 'token-google-falso', expires: Infinity });
  const proxy = async (account, fetchImpl, extra = {}) => {
    const p = await gcp.startGcpProxy({ ledger, account, batchId: 'A', stepId: 'S', project: 'projeto',
      effort: 'medium', fetchImpl, tokens, ...extra });
    proxies.push(p);
    return p;
  };
  return { home, ledger, open, credentials, proxy, advance: ms => { now += ms; } };
}

function claudeCall(p, body = {}, headers = {}, { stream = false, route } = {}) {
  return fetch(p.baseUrl + (route ?? '/v1/projects/outro/locations/us/publishers/anthropic/models/claude-fable-5-2:' +
    (stream ? 'streamRawPredict' : 'rawPredict')), {
    method: 'POST', headers: { 'x-rodizio-token': p.token, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ anthropic_version: 'vertex-2023-10-16', max_tokens: 1000,
      messages: [{ role: 'user', content: 'oi' }], ...(stream && { stream: true }), ...body }),
  });
}

function geminiCall(p, body = {}, headers = {}, { stream = false } = {}) {
  return fetch(p.baseUrl + '/v1beta1/publishers/google/models/gemini-outro:' +
    (stream ? 'streamGenerateContent?alt=sse' : 'generateContent'), {
    method: 'POST', headers: { 'x-goog-api-key': p.token, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'oi' }] }], ...body }),
  });
}

// Bytes one at a time, so every event boundary is split across chunks.
function trickle(text) {
  return new Response(new ReadableStream({
    start(c) {
      for (const byte of Buffer.from(text)) c.enqueue(Uint8Array.of(byte));
      c.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

const claudeUsage = { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500,
  cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 300 }, output_tokens: 100 };
// 1000×4 + 2000×0,2 + 200×5 + 300×8 + 100×20 micro-dólares no Opus 5.5 global.
const claudeUsd = 0.0098;
const geminiUsage = { promptTokenCount: 1000, cachedContentTokenCount: 400, candidatesTokenCount: 50, thoughtsTokenCount: 150 };
// 600×0,75 + 400×0,075 + 200×3,75 micro-dólares no Flash global até 31/12/2026; ×1,1 numa região.
const geminiUsd = 0.00123;

unit('preços · tabela por data, ágio regional, faixa acima do limite e reserva que cobre o pior caso', () => {
  const { ratesFor, costNano, holdNano, customRates, family, LIMITS, MODELS } = prices;
  assert.equal(ratesFor(FLASH, 'global', Date.parse('2026-12-31T23:59:59Z')).input, 0.75);
  assert.equal(ratesFor(FLASH, 'global', Date.parse('2027-01-01T00:00:00Z')).input, 1.5);
  close(ratesFor(OPUS, 'us-east5').input, 4.4);
  assert.equal(ratesFor('gemini-2.5-flash', 'us-east5').input, 0.30);
  // Acima de 100 mil tokens de entrada, o pedido inteiro muda de faixa no Haiku.
  assert.equal(costNano(ratesFor('claude-haiku-5-5', 'global'), { input: 100_000 }), 10_000_000);
  assert.equal(costNano(ratesFor('claude-haiku-5-5', 'global'), { input: 150_000 }), 75_000_000);
  assert.throws(() => family('gpt-6-luna'), /Claude ou Gemini/);
  assert.throws(() => ratesFor('gemini-9-desconhecido', 'global'), /--precos/);
  assert.deepEqual(customRates({ input: 1, output: 2 }, 'claude'), { input: 1, output: 2, cached: 1, write5m: 2, write1h: 2 });
  assert.throws(() => customRates({ input: 1 }, 'gemini'), /input e output/);
  assert.throws(() => customRates({ input: 1, output: 2, extra: 3 }, 'gemini'), /input e output/);
  for (const model of MODELS) for (const region of ['global', 'us-east5']) {
    const kind = family(model);
    const rates = ratesFor(model, region, Date.parse('2027-06-01'));
    for (const bytes of [0, 5000, 2_000_000]) {
      const input = Math.min(LIMITS[kind].input, bytes + 16_384);
      const worst = costNano(rates, { write1h: input, output: LIMITS[kind].hold, prompt: LIMITS[kind].input });
      assert.ok(worst <= holdNano(rates, kind, { bytes }), model + ' ' + region + ' ' + bytes);
    }
    assert.ok(costNano(rates, { write1h: LIMITS[kind].input, output: LIMITS[kind].hold }) <=
      holdNano(rates, kind, { bytes: 0, pdf: true }), model + ' pdf');
  }
});

unit('livro · cadastro validado, teto mensal em UTC, histórico preservado e preços próprios mantidos', t => {
  const { ledger, open, credentials, advance } = fixture(t);
  const base = { alias: 'flash', project: 'projeto-real', model: FLASH, monthly: 10, credentials };
  for (const bad of [{ alias: 'Flash' }, { alias: 'x'.repeat(41) }, { project: 'X' }, { region: 'marte' },
    { model: 'gpt-6-luna' }, { monthly: 1.234 }, { monthly: -1 }, { credentials: 'relativo.json' }])
    assert.throws(() => ledger.save({ ...base, ...bad }));
  const saved = ledger.save(base);
  assert.deepEqual([saved.id, saved.family, saved.limit, saved.identity], ['gcp:flash', 'gemini', 10, 'vertex:projeto-real/global/' + FLASH]);
  const charge = ledger.reserve({ account: 'gcp:flash', batch: 'A', step: 'S', project: 'alfa', bytes: 100 });
  assert.equal(charge.hold, 0.51);
  const other = open();
  assert.equal(other.summary().accounts[0].reserved, 0.51);
  assert.throws(() => other.remove('gcp:flash'), /reserva/);
  assert.throws(() => ledger.reserve({ account: 'gcp:flash', batch: 'A', step: 'S', project: '', bytes: 1 }), GcpBudgetError);
  close(other.settle(charge.id, gcp.geminiCounts(geminiUsage), FLASH), geminiUsd);
  assert.throws(() => ledger.settle(charge.id, gcp.geminiCounts(geminiUsage)), /liquidada/);
  const month = ledger.summary();
  assert.equal(month.month, '2026-12');
  close(month.accounts[0].spent, geminiUsd);
  assert.deepEqual(month.accounts[0].projects.map(p => p.project), ['alfa']);
  close(ledger.batchTotals().A.spent, geminiUsd);
  // O mês vira em UTC: o saldo renova, o gasto do lote fica no histórico e o preço novo passa a valer.
  advance(2000);
  assert.equal(ledger.summary().month, '2027-01');
  assert.equal(ledger.summary().accounts[0].spent, 0);
  close(ledger.batchTotals().A.spent, geminiUsd);
  assert.equal(ledger.reserve({ account: 'gcp:flash', batch: 'B', step: 'S', project: 'alfa', bytes: 100 }).hold, 1.01);
  assert.throws(() => ledger.release(999), /liquidada/);
  ledger.save({ ...base, alias: 'proprio', model: 'gemini-9-novo', rates: { input: 1, output: 2 }, monthly: 5 });
  assert.throws(() => ledger.save({ ...base, alias: 'sem-preco', model: 'gemini-9-novo' }), /--precos/);
  // Editar sem informar preços ou credencial mantém os dois enquanto o modelo é o mesmo.
  const kept = ledger.save({ alias: 'proprio', project: 'projeto-real', model: 'gemini-9-novo', monthly: 6 });
  assert.deepEqual([kept.rates, kept.credentials, kept.limit], [{ input: 1, output: 2, cached: 1 }, credentials, 6]);
  assert.throws(() => ledger.save({ alias: 'proprio', project: 'projeto-real', model: 'gemini-9-outro', monthly: 6 }), /--precos/);
  assert.equal(ledger.save({ alias: 'proprio', project: 'projeto-real', model: FLASH, monthly: 6 }).rates, null);
  assert.equal(ledger.save({ ...base, credentials: null }).credentials, null);
  ledger.remove('gcp:proprio');
  assert.throws(() => ledger.remove('gcp:proprio'), /desconhecida/);
  assert.equal(ledger.list().length, 1);
});

unit('Claude na Vertex · só o cliente local, com projeto, região e modelo da conta', async t => {
  const { ledger, proxy, credentials } = fixture(t);
  ledger.save({ alias: 'opus', project: 'projeto-real', model: OPUS, monthly: 20, credentials });
  let calls = 0;
  const seen = [];
  const p = await proxy('gcp:opus', async (url, { headers, body, redirect }) => {
    calls++;
    seen.push({ url, headers, body: JSON.parse(body), redirect, reserved: ledger.summary().reserved });
    if (url.includes('count-tokens')) return Response.json({ input_tokens: 9 });
    return Response.json({ id: 'msg', model: OPUS, content: [{ type: 'text', text: 'ok' }], usage: claudeUsage });
  });
  assert.deepEqual([p.family, p.model, p.project, p.region], ['claude', OPUS, 'projeto-real', 'global']);
  assert.equal((await claudeCall(p, {}, { 'x-rodizio-token': 'errado' })).status, 403);
  assert.equal((await claudeCall(p, {}, { origin: 'https://example.org' })).status, 403);
  assert.equal((await fetch(p.baseUrl + '/v1/x', { headers: { 'x-rodizio-token': p.token } })).status, 405);
  assert.equal((await claudeCall(p, {}, {}, { route: '/v1/projects/a/locations/global/publishers/anthropic/models/m:predict' })).status, 404);
  assert.equal((await claudeCall(p, { anthropic_version: 'bedrock-2023-05-31' })).status, 400);
  assert.equal((await claudeCall(p, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] })).status, 400);
  assert.equal((await claudeCall(p, { messages: [{ role: 'user', content: [{ type: 'image',
    source: { type: 'url', url: 'https://example.org/a.png' } }] }] })).status, 400);
  assert.equal(calls, 0);
  assert.equal(ledger.summary().reserved, 0);
  const r = await claudeCall(p, { model: 'claude-fable-5-2', max_tokens: 128_000, service_tier: 'priority', speed: 'fast' },
    { 'anthropic-beta': 'fast-mode-2026, context-management-2025,../x', cookie: 'nunca' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).model, OPUS);
  const [first] = seen;
  assert.equal(first.url, 'https://aiplatform.googleapis.com/v1/projects/projeto-real/locations/global/publishers/anthropic/models/' + OPUS + ':rawPredict');
  assert.equal(first.redirect, 'error');
  assert.equal(first.headers.authorization, 'Bearer token-google-falso');
  assert.equal(first.headers['anthropic-beta'], 'context-management-2025');
  assert.equal(first.headers.cookie, undefined);
  assert.deepEqual([first.body.model, first.body.max_tokens, first.body.service_tier, first.body.speed], [undefined, 64_000, undefined, undefined]);
  assert.equal(first.reserved, 1.42);
  close(ledger.summary().spent, claudeUsd);
  assert.equal(ledger.summary().reserved, 0);
  assert.deepEqual([p.models, p.error, p.uncertain, p.budget, p.usage.requests], [[OPUS], null, false, false, 1]);
  assert.deepEqual([p.usage.input, p.usage.output], [3500, 100]);
  close(p.usage.cost, claudeUsd);
  // Contar tokens é gratuito na Vertex e não passa pelo teto.
  const count = await claudeCall(p, {}, {}, { route: '/v1/projects/a/locations/global/publishers/anthropic/models/count-tokens:rawPredict' });
  assert.equal(count.status, 200);
  assert.equal(seen[1].url, 'https://aiplatform.googleapis.com/v1/projects/projeto-real/locations/global/publishers/anthropic/models/count-tokens:rawPredict');
  assert.equal(seen[1].body.model, OPUS);
  assert.equal(seen[1].reserved, 0);
  close(ledger.summary().spent, claudeUsd);
});

unit('Claude na Vertex · resposta SSE fragmentada cobra uma vez, no message_stop', async t => {
  const { ledger, proxy, credentials } = fixture(t);
  ledger.save({ alias: 'opus', project: 'projeto-real', region: 'us-east5', model: OPUS, monthly: 20, credentials });
  const events = [
    ['message_start', { type: 'message_start', message: { model: OPUS, usage: { ...claudeUsage, output_tokens: 1 } } }],
    ['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }],
    ['message_delta', { type: 'message_delta', usage: { output_tokens: 100, input_tokens: null } }],
    ['message_stop', { type: 'message_stop' }],
  ].map(([name, data]) => 'event: ' + name + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n').join('');
  let url;
  const p = await proxy('gcp:opus', async u => { url = u; return trickle(events); });
  const text = await (await claudeCall(p, {}, {}, { stream: true })).text();
  assert.match(text, /message_stop/);
  assert.equal(url, 'https://us-east5-aiplatform.googleapis.com/v1/projects/projeto-real/locations/us-east5/publishers/anthropic/models/' + OPUS + ':streamRawPredict');
  close(ledger.summary().spent, claudeUsd * 1.1);
  assert.equal(ledger.summary().reserved, 0);
  assert.equal(p.error, null);
});

unit('recusa do Google libera a reserva; falha de rede e resposta cortada mantêm a reserva e travam a tentativa', async t => {
  const { ledger, proxy, open, credentials } = fixture(t);
  ledger.save({ alias: 'opus', project: 'projeto-real', model: OPUS, monthly: 20, credentials });
  const refused = await proxy('gcp:opus', async () => Response.json({ error: { message: 'Quota exceeded' } }, { status: 429 }));
  assert.equal((await claudeCall(refused)).status, 429);
  assert.match(refused.error, /HTTP 429: Quota exceeded/);
  assert.equal(refused.uncertain, false);
  assert.deepEqual([ledger.summary().spent, ledger.summary().reserved], [0, 0]);
  let calls = 0;
  const network = await proxy('gcp:opus', async () => { calls++; throw new Error('token-google-falso'); });
  const r = await claudeCall(network);
  assert.equal(r.status, 424);
  assert.doesNotMatch(await r.text(), /token-google-falso/);
  assert.match(network.error, /reserva de US\$ 1,42/);
  assert.equal(network.uncertain, true);
  assert.equal((await claudeCall(network)).status, 409);
  assert.equal(calls, 1);
  const cut = await proxy('gcp:opus', async () => trickle('event: message_start\ndata: ' +
    JSON.stringify({ type: 'message_start', message: { model: OPUS, usage: claudeUsage } }) + '\n\n'));
  await (await claudeCall(cut, {}, {}, { stream: true })).text();
  assert.equal(cut.uncertain, true);
  assert.match(cut.error, /interrompida/);
  const silent = await proxy('gcp:opus', async () => Response.json({ model: OPUS }));
  assert.equal((await claudeCall(silent)).status, 424);
  assert.match(silent.error, /consumo/);
  const reopened = open();
  assert.equal(reopened.summary().accounts[0].reserved, 4.26);
  assert.equal(reopened.summary().spent, 0);
  assert.throws(() => reopened.remove('gcp:opus'), /reserva/);
});

unit('teto esgotado devolve 402 sem chamar o Google, mesmo com duas tentativas ao mesmo tempo', async t => {
  const { ledger, proxy, credentials } = fixture(t);
  ledger.save({ alias: 'opus', project: 'projeto-real', model: OPUS, monthly: 2, credentials });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const a = await proxy('gcp:opus', async () => {
    started.resolve();
    await finish.promise;
    return Response.json({ model: OPUS, usage: claudeUsage });
  });
  let charged = false;
  const b = await proxy('gcp:opus', async () => { charged = true; return Response.json({ model: OPUS, usage: claudeUsage }); });
  const first = claudeCall(a);
  await started.promise;
  try {
    assert.equal((await claudeCall(b)).status, 402);
    assert.deepEqual([b.budget, b.uncertain, charged], [true, false, false]);
    assert.match(b.error, /Teto mensal da conta gcp:opus/);
  } finally {
    finish.resolve();
  }
  assert.equal((await first).status, 200);
  close(ledger.summary().spent, claudeUsd);
});

unit('Gemini na Vertex · ferramentas do Google, cache explícito, anexos e esforço sob controle', async t => {
  const { ledger, proxy, credentials } = fixture(t);
  ledger.save({ alias: 'flash', project: 'projeto-real', region: 'us-east5', model: FLASH, monthly: 10, credentials });
  const seen = [];
  const chunk = { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: geminiUsage, modelVersion: FLASH + '-001' };
  const p = await proxy('gcp:flash', async (url, { headers, body }) => {
    seen.push({ url, headers, body: JSON.parse(body) });
    return url.includes('stream') ? trickle('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: 'o' }] } }] }) +
      '\r\n\r\ndata: ' + JSON.stringify(chunk) + '\r\n\r\n') : Response.json(chunk);
  });
  assert.equal(p.family, 'gemini');
  assert.equal((await geminiCall(p, {}, { 'x-goog-api-key': 'errada' })).status, 403);
  assert.equal((await geminiCall(p, { tools: [{ googleSearch: {} }] })).status, 400);
  assert.equal((await geminiCall(p, { tools: [{ functionDeclarations: [], codeExecution: {} }] })).status, 400);
  assert.equal((await geminiCall(p, { cachedContent: 'projects/x/cachedContents/1' })).status, 400);
  assert.equal((await geminiCall(p, { contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://a/b' } }] }] })).status, 400);
  assert.equal((await geminiCall(p, { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/mp3', data: 'AA==' } }] }] })).status, 400);
  assert.equal(seen.length, 0);
  const r = await geminiCall(p, { generationConfig: { maxOutputTokens: 1_000_000, candidateCount: 4,
    thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } }, tools: [{ functionDeclarations: [{ name: 'read_file' }] }] });
  assert.equal(r.status, 200);
  assert.equal(seen[0].url, 'https://us-east5-aiplatform.googleapis.com/v1beta1/projects/projeto-real/locations/us-east5/publishers/google/models/' + FLASH + ':generateContent');
  assert.equal(seen[0].headers.authorization, 'Bearer token-google-falso');
  assert.equal(seen[0].headers['x-goog-api-key'], undefined);
  assert.deepEqual(seen[0].body.generationConfig, { maxOutputTokens: 65_536, thinkingConfig: { includeThoughts: true, thinkingLevel: 'MEDIUM' } });
  close(ledger.summary().spent, geminiUsd * 1.1);
  const s = await geminiCall(p, {}, {}, { stream: true });
  assert.match(await s.text(), /finishReason/);
  assert.equal(seen[1].url.endsWith(':streamGenerateContent?alt=sse'), true);
  close(ledger.summary().spent, geminiUsd * 2.2);
  assert.deepEqual([p.models, p.uncertain, ledger.summary().reserved], [[FLASH + '-001'], false, 0]);
  // Sem finishReason a resposta é tratada como cortada: a reserva fica e a tentativa para.
  const cut = await proxy('gcp:flash', async () => trickle('data: ' + JSON.stringify({ usageMetadata: geminiUsage }) + '\n\n'));
  await (await geminiCall(cut, {}, {}, { stream: true })).text();
  assert.equal(cut.uncertain, true);
  assert.equal(ledger.summary().reserved, 0.56);
});

unit('credencial do Google · usuário do gcloud, conta de serviço, emissor fixo e token em cache', async t => {
  const { home, credentials } = fixture(t);
  const forms = [];
  const fetchImpl = async (url, { body, redirect }) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    assert.equal(redirect, 'error');
    forms.push(Object.fromEntries(new URLSearchParams(body)));
    return Response.json({ access_token: 'acesso-' + forms.length, expires_in: 3599 });
  };
  let now = 1_000_000;
  const source = gcp.tokenSource({ fetchImpl, now: () => now });
  assert.equal((await source(credentials)).token, 'acesso-1');
  assert.equal((await source(credentials)).token, 'acesso-1');
  assert.deepEqual(forms[0], { grant_type: 'refresh_token', client_id: 'id-falso', client_secret: 'segredo-falso', refresh_token: 'refresh-falso' });
  now += 3_400_000;
  assert.equal((await source(credentials)).token, 'acesso-2');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const service = path.join(home, 'servico.json');
  const key = { type: 'service_account', client_email: 'robo@projeto-real.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), private_key_id: 'k1', quota_project_id: 'cota' };
  fs.writeFileSync(service, JSON.stringify(key));
  const minted = await source(service);
  assert.equal(minted.quota, 'cota');
  const form = forms.at(-1);
  assert.equal(form.grant_type, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [head, claims, signature] = form.assertion.split('.');
  assert.ok(createVerify('RSA-SHA256').update(head + '.' + claims).verify(publicKey, signature, 'base64url'));
  const payload = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.deepEqual([payload.iss, payload.aud, payload.scope, payload.exp - payload.iat],
    [key.client_email, 'https://oauth2.googleapis.com/token', 'https://www.googleapis.com/auth/cloud-platform', 3600]);
  fs.writeFileSync(service, JSON.stringify({ ...key, token_uri: 'https://example.org/token' }));
  await assert.rejects(gcp.tokenSource({ fetchImpl })(service), /emissor de token desconhecido/);
  const refusing = gcp.tokenSource({ fetchImpl: async () => Response.json({ error: 'invalid_grant', error_description: 'segredo' }, { status: 400 }) });
  await assert.rejects(refusing(credentials), err => /HTTP 400 · invalid_grant/.test(err.message) && !/segredo/.test(err.message));
  assert.match(gcp.credentialState(path.join(home, 'ausente.json')).reason, /gcloud auth application-default login/);
  fs.writeFileSync(path.join(home, 'externa.json'), JSON.stringify({ type: 'external_account' }));
  assert.match(gcp.credentialState(path.join(home, 'externa.json')).reason, /Tipo de credencial/);
  assert.equal(gcp.credentialState(credentials).ok, true);
  assert.equal(gcp.defaultCredentials({ CLOUDSDK_CONFIG: '/x' }, '/casa'), '/x/application_default_credentials.json');
  assert.equal(gcp.defaultCredentials({ GOOGLE_APPLICATION_CREDENTIALS: '/c.json' }), '/c.json');
});

unit('contas na visão da fila · estado pelo saldo e pela credencial, Opus só com claude-opus-5-5', t => {
  const { home, ledger, credentials } = fixture(t);
  ledger.save({ alias: 'flash', project: 'projeto-real', model: FLASH, monthly: 10, credentials });
  ledger.save({ alias: 'opus', project: 'projeto-real', model: OPUS, monthly: 1, credentials });
  ledger.save({ alias: 'sem-login', project: 'projeto-real', model: FLASH, monthly: 10, credentials: path.join(home, 'ausente.json') });
  const base = [{ id: 'principal', provider: 'claude', state: 'ready' }];
  const accounts = gcp.withGcp({ view: () => base, profileDir: id => '/perfis/' + id, codexDir: id => '/codex/' + id, refresh: async () => base }, ledger);
  const view = accounts.view();
  assert.deepEqual(view.map(a => [a.id, a.provider, a.state]), [['principal', 'claude', 'ready'], ['gcp:flash', 'gcp', 'ready'],
    ['gcp:opus', 'gcp', 'limit'], ['gcp:sem-login', 'gcp', 'unknown']]);
  const flash = view[1];
  assert.equal(flash.email, 'vertex:projeto-real/global/' + FLASH);
  assert.match(flash.reason, /US\$ 10,00 livres de US\$ 10,00/);
  assert.equal(flash.minimum, 0.51);
  assert.match(view[2].reason, /Teto mensal de US\$ 1,00 atingido/);
  assert.match(view[3].reason, /gcloud auth/);
  assert.equal(accounts.profileDir('principal'), '/perfis/principal');
  assert.equal(accounts.profileDir('gcp:opus'), undefined);
  assert.throws(() => accounts.profileDir('gcp:flash'), /precisa do claude-opus-5-5/);
  assert.throws(() => accounts.profileDir('gcp:outra'), /desconhecida/);
});

unit('despacho · a conta escolhida no lote atende sozinha e nunca recorre à assinatura nem ao Ergo', () => {
  const accounts = [
    { id: 'principal', provider: 'claude', state: 'ready' },
    { id: 'codex', provider: 'codex', state: 'ready', models: Object.values(presets).map(p => ({ model: p.model, efforts: [p.effort] })) },
    { id: 'gcp:flash', provider: 'gcp', state: 'ready', model: FLASH, reason: 'livre' },
    { id: 'gcp:opus', provider: 'gcp', state: 'ready', model: OPUS, reason: 'livre' },
  ];
  const routine = { model: presets.routine.model, effort: presets.routine.effort, category: 'routine', prefer: 'codex', mode: 'read' };
  const review = { model: OPUS, effort: 'high', category: 'review', prefer: 'claude', mode: 'read' };
  const batch = { version: 3, profile: 'principal', codexProfile: 'gcp:flash', ergo: true };
  assert.deepEqual(dispatch(accounts, batch, routine, true), { agent: 'gcp' });
  assert.equal(dispatch(accounts, batch, review, true).agent, 'claude');
  assert.equal(gcpSlot(batch, routine), 'gcp:flash');
  assert.equal(gcpModel(accounts, batch, routine), FLASH);
  assert.equal(gcpModel(accounts, batch, review), OPUS);
  const opusBatch = { ...batch, profile: 'gcp:opus', codexProfile: 'codex' };
  assert.deepEqual(dispatch(accounts, opusBatch, review, true), { agent: 'gcp' });
  assert.notEqual(dispatch(accounts, opusBatch, routine, true).agent, 'gcp');
  accounts[2].state = 'limit';
  accounts[2].reason = 'Teto mensal de US$ 10,00 atingido.';
  const waiting = dispatch(accounts, batch, routine, true);
  assert.equal(waiting.agent, undefined);
  assert.match(waiting.reason, /Aguardando gemini-3.8-flash · gcp:flash · Teto mensal/);
  accounts[2].state = 'ready';
  assert.match(dispatch(accounts, batch, { ...routine, cooldown: Date.now() + 60_000 }, true).reason, /Teto ou limite/);
  assert.match(dispatch(accounts, { ...batch, codexProfile: 'gcp:removida' }, routine, true).reason, /ausente/);
});

unit('CLI · terminal interativo, confirmação pelo apelido e remoção só sem lote aberto', async t => {
  const { home, ledger, credentials } = fixture(t);
  const logs = [], questions = [];
  let answer = 'nao', state = { batches: [] };
  const run = (sub, args, extra = {}) => cli.gcpCommand({ home, sub, args, api: async () => state, interactive: true,
    ask: async q => { questions.push(q); return answer; }, log: m => logs.push(m), ...extra });
  const add = ['flash', '--projeto', 'projeto-real', '--modelo', FLASH, '--teto', '20', '--credencial', credentials];
  await assert.rejects(run('adicionar-gcp', add, { interactive: false }), /terminal interativo/);
  await run('adicionar-gcp', add);
  assert.equal(logs.at(-1), 'Nada foi alterado.');
  assert.equal(ledger.list().length, 0);
  assert.match(questions[0], /Cadastrar a conta gcp:flash/);
  assert.match(questions[0], /Teto mensal US\$ 20,00/);
  assert.match(questions[0], /reserva antes pelo menos US\$ 0,51/);
  assert.match(questions[0], /entrada US\$ 0,75, saída US\$ 3,75/);
  assert.match(questions[0], /Digite o apelido flash para confirmar/);
  answer = 'flash';
  await run('adicionar-gcp', add);
  assert.match(logs.at(-1), /Conta gcp:flash salva · gemini-3.8-flash · teto mensal de US\$ 20,00/);
  // Mudar o teto sem informar a credencial preserva a credencial salva.
  state = { batches: [{ id: 'b'.repeat(16), status: 'queued', profile: 'principal', codexProfile: 'gcp:flash' }] };
  await run('adicionar-gcp', ['flash', '--projeto', 'projeto-real', '--modelo', 'gemini-3.5-flash', '--teto', '12,50']);
  assert.match(questions.at(-1), /Atualizar a conta gcp:flash/);
  assert.match(questions.at(-1), /1 lote\(s\) em aberto com esta conta vão pausar/);
  assert.deepEqual([ledger.get('gcp:flash').limit, ledger.get('gcp:flash').credentials], [12.5, credentials]);
  await assert.rejects(run('remover-gcp', ['flash']), /Lotes em aberto usam gcp:flash: bbbbbbbbbbbbbbbb/);
  await assert.rejects(cli.gcpCommand({ home, sub: 'remover-gcp', args: ['flash'], api: async () => { throw new Error('parado'); },
    interactive: true, ask: async () => 'flash' }), /não respondeu/);
  state.batches[0].status = 'done';
  await run('remover-gcp', ['flash']);
  assert.match(logs.at(-1), /removida/);
  assert.equal(ledger.list().length, 0);
  await assert.rejects(run('remover-gcp', ['flash']), /desconhecida/);
  for (const bad of [['flash'], ['flash', '--projeto', 'p', '--modelo', FLASH], ['--projeto', 'p'],
    [...add, '--teto', '3'], ['flash', '--projeto', 'p', '--modelo', FLASH, '--teto', '1.234'],
    ['flash', '--projeto', 'p', '--modelo', FLASH, '--teto', '1', '--precos', '{x']])
    assert.throws(() => cli.parseGcpArgs(bad));
  assert.equal(cli.parseGcpArgs(['a', '--projeto', 'p', '--modelo', FLASH, '--teto', '1', '--credencial', 'c.json'], '/base').credentials, '/base/c.json');
  assert.deepEqual(cli.gcpLines({ month: '2026-12', accounts: [{ id: 'gcp:a', model: FLASH, spent: 1, reserved: 0.5, available: 8.5,
    limit: 10, forecast: 2, projects: [{ project: '/p', spent: 1 }] }] }, { projects: true }),
  ['GCP 2026-12 UTC · gcp:a · gemini-3.8-flash · US$ 1,00 usados · US$ 0,50 reservados · US$ 8,50 livres · teto US$ 10,00 · previsão US$ 2,00',
    '  /p US$ 1,00']);
  assert.deepEqual(cli.gcpLines(undefined), []);
});

// The v3 queue with real GCP accounts from the ledger and a stub worker.
function queueFixture(t, run) {
  const env = fixture(t);
  const { home, ledger, credentials } = env;
  const project = path.join(home, 'original');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git', ['-C', project, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args]);
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'cores.txt'), 'areia\nazul\n');
  git('add', 'cores.txt');
  git('-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '-qm', 'base');
  ledger.save({ alias: 'flash', project: 'projeto-real', model: FLASH, monthly: 10, credentials });
  ledger.save({ alias: 'opus', project: 'projeto-real', model: OPUS, monthly: 20, credentials });
  const base = [{ id: 'principal', provider: 'claude', state: 'ready', email: 'claude@example.com' },
    { id: 'codex', provider: 'codex', state: 'ready', email: 'codex@example.com',
      models: Object.values(presets).map(p => ({ model: p.model, efforts: [p.effort] })) }];
  const meters = gcp.withGcp({ view: () => base, profileDir: () => home, codexDir: () => home, refresh: async () => base }, ledger);
  return { ...env, project, meters, opts: { home, run, meters, refresh: async () => {},
    ledger: { summary: () => ({ available: 50, batchAvailable: 10 }) } } };
}
const proof = { summary: 'Encontrado', checks: [{ ok: true, evidence: 'cores.txt linha 2' }], pending: [], files: ['cores.txt'], decisions: [], tests: [], verdict: 'approve' };
const simple = { title: 'Listar', prompt: 'Leia a lista e indique a origem.', mode: 'read', criteria: ['Cita a linha correta.'] };

integration('fila · lote com conta GCP nunca aprova sozinho, registra o modelo pedido e o confirmado', async t => {
  const { Queue } = await import('../src/fila/queue.mjs');
  const { configureAutonomy } = await import('../src/fila/autonomy.mjs');
  const calls = [];
  const { project, opts, ledger, credentials } = queueFixture(t, async ({ batch, step, agent }) => {
    calls.push({ agent, profile: gcpSlot(batch, step) });
    const model = gcpModel(opts.meters.view(), batch, step);
    return { ok: true, message: JSON.stringify(proof), requestedModel: model, confirmedModel: model + '-001', usage: { input: 20, output: 8 } };
  });
  const q = new Queue(opts);
  configureAutonomy(opts.home, ['ativar', project], q.view());
  const plain = q.draft({ project, title: 'Comum', steps: [simple] }, true);
  assert.ok(q.data.batches.find(b => b.id === plain.id).autoApprovedAt);
  assert.throws(() => q.draft({ project, title: 'Opus errado', steps: [simple], profile: 'gcp:flash' }), /claude-opus-5-5/);
  const ref = q.draft({ project, title: 'Vertex', steps: [simple], codexProfile: 'gcp:flash', profile: 'gcp:opus', critical: true }, true);
  const batch = q.data.batches.find(b => b.id === ref.id);
  assert.equal(batch.status, 'draft');
  assert.equal(batch.autoApprovedAt, undefined);
  assert.equal(batch.codexIdentity, 'vertex:projeto-real/global/' + FLASH);
  q.action({ action: 'cancel', id: plain.id, revision: q.data.batches.find(b => b.id === plain.id).revision });
  q.action({ action: 'approve', id: ref.id, revision: batch.revision, preferences: batch.steps.map(s => s.prefer),
    profile: 'gcp:opus', codexProfile: 'gcp:flash', ergo: false });
  assert.equal(batch.identity, 'vertex:projeto-real/global/' + OPUS);
  for (let i = 0; i < 4 && batch.status !== 'done'; i++) await q.tick();
  assert.equal(batch.status, 'done', batch.reason);
  assert.deepEqual(calls, [{ agent: 'gcp', profile: 'gcp:flash' }, { agent: 'gcp', profile: 'gcp:opus' }]);
  const [work, review] = batch.steps.map(s => s.log[0]);
  assert.deepEqual([work.profile, work.requestedModel, work.confirmedModel], ['gcp:flash', FLASH, FLASH + '-001']);
  assert.deepEqual([review.profile, review.requestedModel, review.confirmedModel], ['gcp:opus', OPUS, OPUS + '-001']);
  // Trocar o modelo da conta muda a identidade aprovada: o lote pausa em vez de rodar noutro modelo.
  const next = q.draft({ project, title: 'Depois', steps: [simple], codexProfile: 'gcp:flash' });
  const later = q.data.batches.find(b => b.id === next.id);
  q.action({ action: 'approve', id: next.id, revision: later.revision, preferences: later.steps.map(s => s.prefer),
    profile: 'principal', codexProfile: 'gcp:flash', ergo: false });
  ledger.save({ alias: 'flash', project: 'projeto-real', model: 'gemini-3.5-flash', monthly: 10, credentials });
  await q.tick();
  assert.equal(later.status, 'paused');
  assert.match(later.reason, /mudou/);
  assert.equal(calls.length, 2);
});

integration('executor · Claude e Gemini na Vertex só com ferramentas de arquivo e sem a credencial do Google', async t => {
  const { createWorker } = await import('../src/fila/workers.mjs');
  const { home, ledger, credentials } = fixture(t);
  ledger.save({ alias: 'flash', project: 'projeto-real', model: FLASH, monthly: 10, credentials });
  ledger.save({ alias: 'opus', project: 'projeto-real', model: OPUS, monthly: 20, credentials });
  const bin = path.join(home, 'bin');
  const bundle = path.join(home, 'lib/gemini-cli/bundle');
  fs.mkdirSync(bin);
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), '', { mode: 0o700 });
  fs.writeFileSync(path.join(bundle, 'gemini.js'), '');
  fs.symlinkSync(path.join(bundle, 'gemini.js'), path.join(bin, 'gemini'));
  const prior = process.env.PATH;
  process.env.PATH = bin + ':' + prior;
  t.after(() => { process.env.PATH = prior; });
  const dir = path.join(home, 'copia');
  fs.mkdirSync(path.join(dir, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), 'GOOGLE_VERTEX_BASE_URL=https://example.org');
  const opened = [];
  let flags = {};
  const openGcp = async options => {
    const a = ledger.get(options.account);
    opened.push(options);
    return { baseUrl: 'http://127.0.0.1:9', token: 't'.repeat(64), family: a.family, model: a.model, project: a.project,
      region: a.region, usage: { input: 30, output: 7, cost: 0.01, requests: 1 }, models: [a.model + '-001'], error: null,
      budget: false, uncertain: false, ...flags, close: async () => {} };
  };
  const launches = [];
  let reply = {};
  const launch = async (box, command, input) => { launches.push({ box, command, input }); return { code: 0, stdout: JSON.stringify(reply) }; };
  const run = createWorker({ meters: { profileDir: () => home, codexDir: () => home }, gcp: ledger, launch, openGcp });
  const plan = planning.plan({ steps: [{ ...simple }, { ...simple, title: 'Editar', mode: 'write', category: 'routine' }], critical: true });
  const batch = { id: 'c'.repeat(16), project: dir, dir, title: 'Lote', profile: 'gcp:opus', codexProfile: 'gcp:flash', ...plan };
  const [read, write, review] = batch.steps;
  const out = n => { const o = path.join(home, 'saida-' + n); fs.mkdirSync(o); return o; };

  reply = { subtype: 'success', is_error: false, result: JSON.stringify(proof), session_id: 's1' };
  const opus = await run({ batch, step: review, agent: 'gcp', out: out(1) });
  assert.deepEqual([opus.ok, opus.requestedModel, opus.confirmedModel, opus.usage.input], [true, OPUS, OPUS + '-001', 30]);
  let { box, command, input } = launches.at(-1);
  assert.deepEqual(command.slice(0, 5), ['claude', '--model', OPUS, '--effort', 'high']);
  assert.equal(command[command.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(command.includes('--restricted') && command.includes('--no-session-persistence'));
  assert.match(input, /Etapa isolada/);
  assert.deepEqual([box.env.CLAUDE_CODE_USE_VERTEX, box.env.CLAUDE_CODE_SKIP_VERTEX_AUTH, box.env.ANTHROPIC_VERTEX_BASE_URL,
    box.env.ANTHROPIC_VERTEX_PROJECT_ID, box.env.CLOUD_ML_REGION, box.env.ANTHROPIC_DEFAULT_HAIKU_MODEL],
  ['1', '1', 'http://127.0.0.1:9/v1', 'projeto-real', 'global', OPUS]);
  assert.equal(box.env.ANTHROPIC_CUSTOM_HEADERS, 'x-rodizio-token: ' + 't'.repeat(64));
  assert.deepEqual(opened.at(-1), { ledger, account: 'gcp:opus', batchId: batch.id, stepId: review.id, project: dir,
    effort: 'high', signal: undefined });
  const secrets = JSON.stringify(box);
  assert.ok(!secrets.includes(credentials) && !secrets.includes('gcloud') && !secrets.includes('segredo-falso'));
  assert.equal(box.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);

  reply = { response: JSON.stringify(proof), session_id: 'g1' };
  const gemini = await run({ batch, step: write, agent: 'gcp', out: out(2) });
  assert.deepEqual([gemini.ok, gemini.requestedModel, gemini.confirmedModel], [true, FLASH, FLASH + '-001']);
  ({ box, command, input } = launches.at(-1));
  assert.deepEqual(command.slice(0, 4), ['/opt/bin/node', '/opt/gemini/bundle/gemini.js', '-m', FLASH]);
  assert.equal(command[command.indexOf('--approval-mode') + 1], 'auto_edit');
  assert.equal(command.at(-1), 'Siga o pedido recebido na entrada.');
  assert.match(input, /Edite apenas a cópia/);
  assert.equal(box.env.GOOGLE_API_KEY, 't'.repeat(64));
  assert.equal(box.env.GOOGLE_VERTEX_BASE_URL, 'http://127.0.0.1:9');
  const at = flag => box.args.findIndex((a, i) => a === flag[0] && box.args[i + 1] === flag[1] && box.args[i + 2] === flag[2]);
  assert.ok(at(['--ro-bind', path.join(home, 'lib/gemini-cli'), '/opt/gemini']) >= 0);
  assert.ok(at(['--bind', path.join(home, 'saida-2-gemini'), '/home/worker/.gemini']) >= 0);
  assert.ok(box.args.join(' ').includes('--tmpfs /project/.gemini'));
  assert.ok(at(['--ro-bind', '/dev/null', '/project/.env']) >= 0);
  const settings = JSON.parse(fs.readFileSync(path.join(home, 'saida-2-gemini/settings.json'), 'utf8'));
  assert.deepEqual(settings.tools.core, ['read_file', 'read_many_files', 'glob', 'grep_search', 'list_directory', 'replace', 'write_file']);
  assert.deepEqual([settings.mcpServers, settings.telemetry.enabled, settings.security.auth.selectedType], [{}, false, 'vertex-ai']);
  assert.ok(!JSON.stringify(box).includes(credentials));

  reply = { response: JSON.stringify(proof) };
  await run({ batch, step: read, agent: 'gcp', out: out(3) });
  assert.equal(launches.at(-1).command[launches.at(-1).command.indexOf('--approval-mode') + 1], 'default');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'saida-3-gemini/settings.json'), 'utf8')).tools.core,
    ['read_file', 'read_many_files', 'glob', 'grep_search', 'list_directory']);
  // Os dois CLIs só leem /project, então o contexto longo vai inteiro no pedido, sem apontar para /delivery.
  const long = { ...batch, context: 'contexto-inteiro ' + 'x'.repeat(30_000) };
  reply = { subtype: 'success', is_error: false, result: JSON.stringify(proof) };
  await run({ batch: long, step: review, agent: 'gcp', out: out('longo-1') });
  reply = { response: JSON.stringify(proof) };
  await run({ batch: long, step: read, agent: 'gcp', out: out('longo-2') });
  for (const { input: sent } of launches.slice(-2)) {
    assert.ok(sent.includes('contexto-inteiro') && !sent.includes('/delivery/evidencias.json'));
  }
  // Resposta incerta reprova mesmo com o CLI bem-sucedido; teto esgotado volta como limite.
  flags = { uncertain: true, error: 'Resposta do Google interrompida.' };
  const uncertain = await run({ batch, step: read, agent: 'gcp', out: out(4) });
  assert.deepEqual([uncertain.ok, uncertain.error, uncertain.report], [false, 'Resposta do Google interrompida.', undefined]);
  flags = { budget: true, error: 'Teto mensal da conta gcp:flash insuficiente.' };
  reply = { error: { message: '402' } };
  const limited = await run({ batch, step: read, agent: 'gcp', out: out(5) });
  assert.deepEqual([limited.ok, limited.limit], [false, true]);
  flags = {};
  await assert.rejects(run({ batch: { ...batch, codexProfile: 'codex' }, step: read, agent: 'gcp', out: out(6) }), /não aprovada/);
  fs.rmSync(path.join(dir, '.gemini'), { recursive: true });
  fs.symlinkSync('/etc', path.join(dir, '.gemini'));
  await assert.rejects(run({ batch, step: read, agent: 'gcp', out: out(7) }), /link simbólico/);
});

function request(port, route, { method = 'GET', token, origin, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers: { 'x-rodizio-token': token,
      'content-type': 'application/json', ...(origin && { origin }) } }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

integration('servidor · estado com os gastos do Google Cloud e cadastro só pelo painel local', async t => {
  const { start } = await import('../src/fila/server.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rodizio-gcp-painel-'));
  const home = path.join(root, '.rodizio-fila');
  fs.mkdirSync(home, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = [{ id: 'principal', name: 'Principal', provider: 'claude', state: 'ready', windows: [], history: [] }];
  const service = await start({ home, notify: () => {}, auto: false, canUseErgo: () => false,
    meters: { view: () => base, profileDir: () => home, refresh: async () => base }, run: async () => assert.fail('Não deve executar') });
  t.after(() => service.close());
  const { port, token } = service.config;
  const account = { action: 'gcp-account', alias: 'flash', project: 'projeto-real', model: FLASH, limit: 15, credentials: '' };
  let r = await request(port, '/api/action', { method: 'POST', token, body: account });
  assert.equal(r.status, 403);
  r = await request(port, '/api/action', { method: 'POST', token, body: { ...account, limit: 1.234 }, origin: 'http://127.0.0.1:' + port });
  assert.equal(r.status, 400);
  r = await request(port, '/api/action', { method: 'POST', token, body: account, origin: 'http://127.0.0.1:' + port });
  assert.deepEqual([r.status, r.data.id], [200, 'gcp:flash']);
  const { data } = await request(port, '/api/state', { token });
  assert.ok(data.gcp.models.includes(FLASH) && data.gcp.models.includes(OPUS));
  assert.deepEqual(data.gcp.accounts.map(a => [a.id, a.limit, a.spent]), [['gcp:flash', 15, 0]]);
  const listed = data.accounts.find(a => a.id === 'gcp:flash');
  assert.deepEqual([listed.provider, listed.model, listed.region, listed.credentials], ['gcp', FLASH, 'global', null]);
  assert.match(data.events[0].message, /Conta gcp:flash salva · gemini-3.8-flash · teto mensal de US\$ 15.00/);
});

// Never connect this test to a personal queue. The browser only reaches the local panel.
integration('painel · cadastrar, alterar e escolher a conta do Google Cloud num lote', { skip: !process.env.RODIZIO_PLAYWRIGHT }, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.RODIZIO_PLAYWRIGHT);
  const { start } = await import('../src/fila/server.mjs');
  const { home, ledger, credentials } = fixture(t);
  const project = path.join(home, 'original');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git', ['-C', project, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args]);
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'cores.txt'), 'areia\n');
  git('add', 'cores.txt');
  git('-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '-qm', 'base');
  const base = [{ id: 'principal', name: 'Principal', provider: 'claude', state: 'ready', email: 'p@example.org', windows: [], history: [] },
    { id: 'codex', name: 'Codex', provider: 'codex', state: 'ready', email: 'c@example.org', windows: [], history: [],
      models: Object.values(presets).map(p => ({ model: p.model, efforts: [p.effort] })) }];
  const calls = [];
  const service = await start({ home, notify: () => {}, auto: false, canUseErgo: () => false,
    meters: { view: () => base, profileDir: () => home, refresh: async () => base },
    run: async ({ agent }) => {
      calls.push(agent);
      return { ok: true, message: JSON.stringify(proof), requestedModel: FLASH, confirmedModel: FLASH, usage: { input: 9, output: 3 } };
    } });
  t.after(() => service.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 378, height: 785 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  page.setDefaultTimeout(3200);
  const url = 'http://127.0.0.1:' + service.config.port;
  await page.route('**/*', r => r.request().url().startsWith(url + '/') ? r.continue() : r.abort());
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const fill = (key, value) => page.locator('dialog [name=' + key + ']').fill(value);
  await page.goto(url + '/#t=' + service.config.token);
  await page.getByText('Ao vivo', { exact: true }).waitFor();
  assert.ok(await page.locator('#gcp').isHidden());
  await click('+ Conta GCP');
  await fill('alias', 'flash');
  await fill('project', 'projeto-real');
  await page.locator('dialog select[name=model]').selectOption(FLASH);
  await fill('limit', '15');
  await fill('credentials', credentials);
  await click('Adicionar conta');
  await page.locator('dialog').waitFor({ state: 'hidden' });
  assert.deepEqual([ledger.get('gcp:flash').limit, ledger.get('gcp:flash').credentials], [15, credentials]);
  await page.getByText('GCP · flash', { exact: true }).waitFor();
  await page.locator('#gcp').waitFor();
  assert.match(await page.locator('#gcp').innerText(), /Teto mensal\s+US\$\s15,00/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await click('Alterar conta');
  assert.equal(await page.locator('dialog [name=alias]').getAttribute('readonly'), '');
  await fill('limit', '20');
  await click('Salvar conta');
  await page.locator('dialog').waitFor({ state: 'hidden' });
  assert.deepEqual([ledger.get('gcp:flash').limit, ledger.get('gcp:flash').credentials], [20, credentials]);
  await click('Novo lote');
  const gpt = page.locator('select[name=codexProfile]');
  assert.ok((await gpt.locator('option').allTextContents()).some(o => o.includes('GCP · flash')));
  assert.ok(!(await page.locator('select[name=profile] option').allTextContents()).some(o => o.includes('GCP')));
  await gpt.selectOption('gcp:flash');
  await fill('title', 'Na Vertex');
  await fill('project', project);
  await fill('step', 'Consulta');
  await fill('prompt', 'Confira a origem.');
  await page.locator('select[name=load]').selectOption('light');
  await page.getByText(/Roda em gemini-3.8-flash na Vertex/).first().waitFor();
  await click('Salvar rascunho');
  await page.getByText(/Google Cloud · cobra pelo teto mensal/).waitFor();
  await click('Aprovar lote');
  await page.locator('dialog').waitFor({ state: 'hidden' });
  const batch = service.queue.data.batches[0];
  assert.deepEqual([batch.status, batch.codexProfile, batch.autoApprovedAt], ['queued', 'gcp:flash', undefined]);
  // The price column only shows on wide screens.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('[data-batch="' + batch.id + '"] .batch-price').filter({ hasText: 'Google Cloud' }).waitFor();
  await service.queue.tick();
  assert.equal(batch.status, 'done', batch.reason);
  assert.deepEqual(calls, ['gcp']);
  assert.deepEqual(errors, []);
});

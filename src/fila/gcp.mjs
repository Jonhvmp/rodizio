// Vertex AI accounts. The Google credential stays in the service process: each attempt gets a
// loopback proxy that checks a random token, forces the account's project, region and model,
// reserves the worst case before calling Google and settles with the usage Google returns.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSign, randomBytes, timingSafeEqual } from 'node:crypto';
import { GcpBudgetError } from './gcp-ledger.mjs';
import { LIMITS, MODELS, isGcp } from './gcp-prices.mjs';

export const GCP_OPUS = 'claude-opus-5-5';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const MAX_BODY = 32 * 1024 * 1024;
const MAX_REPLY = 64 * 1024 * 1024;
// Images are resized by the provider; this covers the largest tile count of one image.
const IMAGE_TOKENS = 6000;

class Bad extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const money = n => 'US$ ' + n.toFixed(2).replace('.', ',');

export function defaultCredentials(env = process.env, home = os.homedir()) {
  return env.GOOGLE_APPLICATION_CREDENTIALS ||
    path.join(env.CLOUDSDK_CONFIG || path.join(home, '.config/gcloud'), 'application_default_credentials.json');
}

function readCredential(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Credencial do Google ausente. Rode gcloud auth application-default login ou informe o arquivo da conta de serviço.');
    throw new Error('Credencial do Google ilegível em ' + file + '.');
  }
  if (data?.type === 'authorized_user' && [data.client_id, data.client_secret, data.refresh_token].every(v => typeof v === 'string' && v))
    return data;
  if (data?.type === 'service_account' && typeof data.client_email === 'string' && typeof data.private_key === 'string') {
    // A rewritten token_uri would send the signed assertion elsewhere.
    if (data.token_uri && data.token_uri !== TOKEN_URI) throw new Error('A credencial aponta para um emissor de token desconhecido.');
    return data;
  }
  throw new Error('Tipo de credencial do Google não aceito. Use gcloud auth application-default login ou a chave de uma conta de serviço.');
}

const checked = new Map();
// Only reads the file. Minting a token needs the network and happens per attempt.
export function credentialState(file) {
  try {
    const { mtimeMs } = fs.statSync(file);
    const hit = checked.get(file);
    if (hit?.mtimeMs === mtimeMs) return hit.state;
    readCredential(file);
    const state = { ok: true, reason: '' };
    checked.set(file, { mtimeMs, state });
    return state;
  } catch (error) {
    return { ok: false, reason: error.code === 'ENOENT'
      ? 'Credencial do Google ausente. Rode gcloud auth application-default login.' : error.message };
  }
}

export function tokenSource({ fetchImpl = fetch, now = Date.now } = {}) {
  const cache = new Map();
  return async (file, signal) => {
    const hit = cache.get(file);
    if (hit && hit.expires - 300_000 > now()) return hit;
    const c = readCredential(file);
    let form;
    if (c.type === 'authorized_user') {
      form = { grant_type: 'refresh_token', client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token };
    } else {
      const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
      const iat = Math.floor(now() / 1000);
      const unsigned = b64({ alg: 'RS256', typ: 'JWT', ...(c.private_key_id && { kid: c.private_key_id }) }) + '.' +
        b64({ iss: c.client_email, scope: SCOPE, aud: TOKEN_URI, iat, exp: iat + 3600 });
      const signature = createSign('RSA-SHA256').update(unsigned).sign(c.private_key, 'base64url');
      form = { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + signature };
    }
    const r = await fetchImpl(TOKEN_URI, { method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || typeof d.access_token !== 'string' || !d.access_token) {
      const code = typeof d.error === 'string' && /^[a-z_]{1,40}$/.test(d.error) ? ' · ' + d.error : '';
      throw new Error('O Google recusou a credencial (HTTP ' + r.status + code + '). Renove com gcloud auth application-default login.');
    }
    const seconds = Number.isFinite(d.expires_in) && d.expires_in > 0 ? Math.min(d.expires_in, 3600) : 3600;
    const entry = { token: d.access_token, quota: typeof c.quota_project_id === 'string' ? c.quota_project_id : undefined,
      expires: now() + seconds * 1000 };
    cache.set(file, entry);
    return entry;
  };
}

export function vertexHost(region) {
  if (region === 'global') return 'aiplatform.googleapis.com';
  if (region === 'us' || region === 'eu') return 'aiplatform.' + region + '.rep.googleapis.com';
  return region + '-aiplatform.googleapis.com';
}

// Walks request content for media. URL and file references have no size to bound, so they stay out.
function media(node, found = { pdf: false, images: 0 }, depth = 0) {
  if (depth > 40 || !node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const item of node) media(item, found, depth + 1);
    return found;
  }
  if (node.fileData || node.source?.type === 'url' || node.source?.type === 'file')
    throw new Bad(400, 'Arquivos por endereço ficam fora do teto do Rodízio.');
  const mime = node.inlineData?.mimeType ?? node.source?.media_type;
  if (typeof mime === 'string') {
    if (mime.startsWith('image/')) found.images++;
    else if (mime === 'application/pdf') found.pdf = true;
    else if (!mime.startsWith('text/')) throw new Bad(400, 'Áudio, vídeo e outros anexos ficam fora do teto do Rodízio.');
  }
  for (const value of Object.values(node)) if (value && typeof value === 'object') media(value, found, depth + 1);
  return found;
}

function object(raw) {
  let p;
  try { p = JSON.parse(raw); } catch { throw new Bad(400, 'Pedido sem JSON válido.'); }
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Bad(400, 'Pedido sem JSON válido.');
  return p;
}

function claudePayload(raw) {
  const p = object(raw);
  if (p.anthropic_version !== 'vertex-2023-10-16') throw new Bad(400, 'Versão da API do Claude na Vertex inesperada.');
  if (!Array.isArray(p.tools ?? [])) throw new Bad(400, 'Lista de ferramentas inválida.');
  // Server tools (web search, code execution) bill outside the token price table.
  if ((p.tools ?? []).some(t => t?.type && t.type !== 'custom'))
    throw new Bad(400, 'Ferramentas do servidor ficam fora do teto do Rodízio.');
  for (const key of ['model', 'service_tier', 'speed', 'inference_geo', 'container', 'mcp_servers']) delete p[key];
  const asked = Number.isSafeInteger(p.max_tokens) && p.max_tokens > 0 ? p.max_tokens : LIMITS.claude.output;
  p.max_tokens = Math.min(asked, LIMITS.claude.output);
  const found = media([p.system, p.messages]);
  return { body: JSON.stringify(p), stream: p.stream === true, ...found };
}

function geminiPayload(raw, effort) {
  const p = object(raw);
  if (p.cachedContent) throw new Bad(400, 'O cache explícito do Gemini cobra armazenamento fora do teto do Rodízio.');
  if (!Array.isArray(p.tools ?? [])) throw new Bad(400, 'Lista de ferramentas inválida.');
  if ((p.tools ?? []).some(t => !t || typeof t !== 'object' || Object.keys(t).some(k => k !== 'functionDeclarations')))
    throw new Bad(400, 'Busca, execução de código e outras ferramentas do Google ficam fora do teto do Rodízio.');
  const g = p.generationConfig && typeof p.generationConfig === 'object' ? p.generationConfig : {};
  const asked = Number.isSafeInteger(g.maxOutputTokens) && g.maxOutputTokens > 0 ? g.maxOutputTokens : LIMITS.gemini.output;
  g.maxOutputTokens = Math.min(asked, LIMITS.gemini.output);
  delete g.candidateCount;
  const level = { low: 'LOW', medium: 'MEDIUM', high: 'HIGH', xhigh: 'HIGH' }[effort];
  if (level && g.thinkingConfig && typeof g.thinkingConfig === 'object' && 'thinkingLevel' in g.thinkingConfig)
    g.thinkingConfig.thinkingLevel = level;
  p.generationConfig = g;
  const found = media([p.systemInstruction, p.contents]);
  return { body: JSON.stringify(p), ...found };
}

const whole = n => Number.isSafeInteger(n) && n >= 0;

export function claudeCounts(u) {
  if (!whole(u?.input_tokens) || !whole(u?.output_tokens)) return null;
  const written = whole(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0;
  const split = u.cache_creation;
  // Without the split, every cache write is priced at the one-hour rate, the higher one.
  const write1h = whole(split?.ephemeral_1h_input_tokens) ? Math.min(split.ephemeral_1h_input_tokens, written)
    : whole(split?.ephemeral_5m_input_tokens) ? Math.max(0, written - split.ephemeral_5m_input_tokens) : written;
  return { input: u.input_tokens, cached: whole(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0,
    write5m: written - write1h, write1h, output: u.output_tokens };
}

export function geminiCounts(m) {
  if (!whole(m?.promptTokenCount)) return null;
  const cached = whole(m.cachedContentTokenCount) ? Math.min(m.cachedContentTokenCount, m.promptTokenCount) : 0;
  const tool = whole(m.toolUsePromptTokenCount) ? m.toolUsePromptTokenCount : 0;
  // Thinking tokens are billed at the output rate.
  const output = (whole(m.candidatesTokenCount) ? m.candidatesTokenCount : 0) + (whole(m.thoughtsTokenCount) ? m.thoughtsTokenCount : 0);
  return { input: m.promptTokenCount - cached + tool, cached, output, prompt: m.promptTokenCount + tool };
}

function deny(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'rodizio', code: status, message } }));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Bad(413, 'Pedido acima de 32 MB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readReply(response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
    if (text.length > MAX_REPLY) throw new Error('Resposta acima do limite.');
  }
}

function parseEvent(block) {
  const data = [];
  let name = '';
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) name = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  let json;
  try { json = data.length ? JSON.parse(data.join('\n')) : undefined; } catch { /* keep-alive or [DONE] */ }
  return { name, json };
}

function route(url, kind) {
  const [pathname, query = ''] = url.split('?');
  if (kind === 'claude') {
    if (/^\/v1\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/count-tokens:rawPredict$/.test(pathname))
      return { version: 'v1', method: 'count' };
    const m = pathname.match(/^\/v1\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/[^/:]+:(rawPredict|streamRawPredict)$/);
    return m && query === '' ? { version: 'v1', method: m[1] } : null;
  }
  const m = pathname.match(/^\/(v1|v1beta1)\/(?:projects\/[^/]+\/locations\/[^/]+\/)?publishers\/google\/models\/[^/:]+:(generateContent|streamGenerateContent|countTokens)$/);
  if (!m || !['', 'alt=sse'].includes(query)) return null;
  return { version: m[1], method: m[2] === 'countTokens' ? 'count' : m[2], query: query ? '?' + query : '' };
}

export async function startGcpProxy({ ledger, account: id, batchId, stepId, project, effort, signal, fetchImpl = fetch,
  tokens = tokenSource() }) {
  const account = ledger.get(id);
  if (!account) throw new Error('Conta do Google Cloud desconhecida: ' + id + '.');
  const kind = account.family;
  const secret = randomBytes(32).toString('hex');
  const expected = Buffer.from(secret);
  const closing = new AbortController();
  const stop = AbortSignal.any([closing.signal, ...(signal ? [signal] : [])]);
  const models = new Set();
  const usage = { input: 0, output: 0, cost: 0, requests: 0 };
  let error = null, failed = false, budget = false;
  const credentials = account.credentials ?? defaultCredentials();
  const base = 'https://' + vertexHost(account.region) + '/';

  function fail(message, uncertain) {
    error = message;
    if (uncertain) failed = true;
  }

  function settle(charge, counts, confirmed) {
    const cost = ledger.settle(charge.id, counts, confirmed);
    usage.input += counts.input + counts.cached + (counts.write5m ?? 0) + (counts.write1h ?? 0);
    usage.output += counts.output;
    usage.cost += cost;
    usage.requests++;
    if (confirmed) models.add(confirmed);
  }

  async function forward(req, res, r) {
    const raw = await readBody(req);
    const prepared = r.method === 'count' ? null : kind === 'claude' ? claudePayload(raw) : geminiPayload(raw, effort);
    let body = prepared?.body;
    if (!prepared) {
      const p = object(raw);
      if (kind === 'claude') p.model = account.model;
      else delete p.model;
      body = JSON.stringify(p);
    }
    const publisher = kind === 'claude' ? 'anthropic' : 'google';
    const model = kind === 'claude' && r.method === 'count' ? 'count-tokens' : account.model;
    const method = r.method === 'count' ? (kind === 'claude' ? 'rawPredict' : 'countTokens') : r.method;
    const url = base + r.version + '/projects/' + account.project + '/locations/' + account.region + '/publishers/' +
      publisher + '/models/' + model + ':' + method + (r.query ?? '');
    let credential;
    try {
      credential = await tokens(credentials, stop);
    } catch (err) {
      fail(err.message.slice(0, 300));
      return deny(res, 502, err.message.slice(0, 300));
    }
    const headers = { authorization: 'Bearer ' + credential.token, 'content-type': 'application/json',
      ...(credential.quota && { 'x-goog-user-project': credential.quota }) };
    const betas = String(req.headers['anthropic-beta'] ?? '').split(',').map(b => b.trim())
      .filter(b => /^[a-z0-9-]{1,80}$/.test(b) && !/fast|priority/.test(b));
    if (kind === 'claude' && betas.length) headers['anthropic-beta'] = betas.join(',');
    // Token counting is free on Vertex. It never touches the budget.
    if (!prepared) {
      let upstream, text;
      try {
        upstream = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal: stop });
        text = await readReply(upstream);
      } catch {
        return deny(res, 424, 'Falha de comunicação com o Google.');
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      return res.end(text);
    }
    let charge;
    try {
      charge = ledger.reserve({ account: account.id, batch: batchId, step: stepId, project, pdf: prepared.pdf,
        bytes: Buffer.byteLength(body) + prepared.images * IMAGE_TOKENS });
    } catch (err) {
      if (!(err instanceof GcpBudgetError)) throw err;
      budget = true;
      fail(err.message);
      return deny(res, 402, err.message);
    }
    let upstream;
    try {
      upstream = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal: stop });
    } catch {
      fail('Falha de comunicação com o Google. A reserva de ' + money(charge.hold) + ' fica no teto até a conferência.', true);
      return deny(res, 424, 'Falha de comunicação com o Google.');
    }
    if (!upstream.ok) {
      // Google does not bill a request it refused.
      const text = await readReply(upstream).catch(() => '');
      ledger.release(charge.id);
      const detail = (() => { try { return JSON.parse(text)?.error?.message; } catch { return undefined; } })();
      error = 'Google respondeu HTTP ' + upstream.status + (typeof detail === 'string' ? ': ' + detail.slice(0, 300) : '.');
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      return res.end(text);
    }
    const stream = kind === 'claude' ? prepared.stream : r.method === 'streamGenerateContent';
    if (!stream) {
      let text, data;
      try {
        text = await readReply(upstream);
        data = JSON.parse(text);
      } catch {
        fail('Resposta do Google incompleta. A reserva de ' + money(charge.hold) + ' fica no teto até a conferência.', true);
        return deny(res, 424, 'Resposta do Google incompleta.');
      }
      const counts = kind === 'claude' ? claudeCounts(data?.usage) : geminiCounts(data?.usageMetadata);
      if (!counts) {
        fail('O Google não informou o consumo. A reserva de ' + money(charge.hold) + ' fica no teto até a conferência.', true);
        return deny(res, 424, 'Consumo não informado.');
      }
      settle(charge, counts, kind === 'claude' ? data.model : data.modelVersion);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(text);
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const decoder = new TextDecoder();
    let pending = '', usageSeen, confirmed, finished = false, broken = false, settled = false;
    const handle = block => {
      const { json } = parseEvent(block);
      if (kind === 'claude') {
        if (json?.type === 'message_start') {
          usageSeen = { ...json.message?.usage };
          confirmed = json.message?.model;
        } else if (json?.type === 'message_delta' && json.usage) {
          usageSeen = { ...usageSeen, ...Object.fromEntries(Object.entries(json.usage).filter(([, v]) => v != null)) };
        } else if (json?.type === 'message_stop') {
          const counts = claudeCounts(usageSeen);
          if (!counts) broken = true;
          else {
            settle(charge, counts, confirmed);
            settled = true;
          }
        } else if (json?.type === 'error') broken = true;
      } else if (json) {
        if (json.error) broken = true;
        if (json.usageMetadata) usageSeen = json.usageMetadata;
        if (json.modelVersion) confirmed = json.modelVersion;
        if (json.candidates?.some(c => c?.finishReason)) finished = true;
      }
      if (!res.destroyed) res.write(block + '\n\n');
    };
    try {
      for await (const chunk of upstream.body) {
        pending += decoder.decode(chunk, { stream: true });
        if (pending.length > MAX_REPLY) throw new Error('Evento acima do limite.');
        const blocks = pending.split(/\r?\n\r?\n/);
        pending = blocks.pop();
        for (const block of blocks) if (block.trim()) handle(block);
      }
      pending += decoder.decode();
      if (pending.trim()) handle(pending);
    } catch {
      broken = true;
    }
    if (kind === 'gemini' && !broken && finished) {
      const counts = geminiCounts(usageSeen);
      if (counts) {
        settle(charge, counts, confirmed);
        settled = true;
      }
    }
    if (!settled) fail('Resposta do Google interrompida. A reserva de ' + money(charge.hold) + ' fica no teto até a conferência.', true);
    res.end();
  }

  const server = http.createServer(async (req, res) => {
    const host = '127.0.0.1:' + server.address()?.port;
    if (req.headers.host !== host || req.headers.origin) return deny(res, 403, 'Origem recusada.');
    const given = Buffer.from(String(req.headers[kind === 'claude' ? 'x-rodizio-token' : 'x-goog-api-key'] ?? ''));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return deny(res, 403, 'Credencial local inválida.');
    if (req.method !== 'POST') return deny(res, 405, 'Método recusado.');
    const r = route(req.url, kind);
    if (!r) return deny(res, 404, 'Rota recusada pelo Rodízio.');
    if (failed) return deny(res, 409, 'Uma chamada anterior ficou sem custo confirmado. A tentativa para aqui.');
    try {
      await forward(req, res, r);
    } catch (err) {
      if (err instanceof Bad) return deny(res, err.status, err.message);
      if (stop.aborted) return deny(res, 499, 'Tentativa cancelada.');
      fail('Falha no controle de gastos do Google Cloud.', true);
      return deny(res, 500, 'Falha no controle de gastos do Google Cloud.');
    }
  });
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port, token: secret, family: kind, model: account.model,
    project: account.project, region: account.region, usage, get models() { return [...models]; },
    get error() { return error; }, get budget() { return budget; }, get uncertain() { return failed; },
    close: () => new Promise(resolve => {
      closing.abort();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

// Accounts the panel and the queue see. A Google account has no quota windows: its state comes from
// the credential file and from the month's balance against the smallest possible reservation.
export function gcpAccounts(ledger) {
  const summary = ledger.summary();
  return ledger.list().map(a => {
    const s = summary.accounts.find(x => x.id === a.id);
    const credential = credentialState(a.credentials ?? defaultCredentials());
    const minimum = ledger.minimum(a.id);
    const state = !credential.ok ? 'unknown' : s.available < minimum ? 'limit' : 'ready';
    const reason = !credential.ok ? credential.reason
      : state === 'limit' ? 'Teto mensal de ' + money(a.limit) + ' atingido. Renova no dia 1 em UTC.'
        : money(s.available) + ' livres de ' + money(a.limit) + ' no mês';
    return { id: a.id, provider: 'gcp', name: 'GCP · ' + a.alias, email: a.identity, family: a.family, model: a.model,
      project: a.project, region: a.region, credentials: a.credentials, state, reason, windows: [], history: [],
      at: Date.now(), limit: a.limit, spent: s.spent, reserved: s.reserved, available: s.available,
      forecast: s.forecast, minimum, projects: s.projects, customPrices: Boolean(a.rates) };
  });
}

// The queue and the workers keep calling the same methods as before; Google accounts join the list.
export function withGcp(meters, ledger) {
  return {
    view: () => [...meters.view(), ...gcpAccounts(ledger)],
    profileDir: id => {
      if (!isGcp(id)) return meters.profileDir(id);
      const a = ledger.get(id);
      if (!a) throw new Error('Conta do Google Cloud desconhecida: ' + id + '.');
      if (a.model !== GCP_OPUS)
        throw new Error('A conta ' + id + ' usa ' + a.model + '. No lugar da conta do Claude, ela precisa do ' + GCP_OPUS +
          ', exigido na estratégia e na revisão final. Escolha-a como conta das demais etapas.');
      return undefined;
    },
    codexDir: id => meters.codexDir(id),
    refresh: () => meters.refresh(),
  };
}

export const GCP_MODELS = MODELS;

// Same rule as the Claude worker: file tools only, no shell, web or MCP. Editing tools only in write steps.
export function geminiSettings(write) {
  const read = ['read_file', 'read_many_files', 'glob', 'grep_search', 'list_directory'];
  return { tools: { core: write ? [...read, 'replace', 'write_file'] : read }, mcpServers: {},
    telemetry: { enabled: false }, privacy: { usageStatisticsEnabled: false },
    general: { disableAutoUpdate: true, disableUpdateNag: true }, security: { auth: { selectedType: 'vertex-ai' } } };
}

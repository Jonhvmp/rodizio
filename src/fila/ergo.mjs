import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BudgetError, MAX_OUTPUT } from './ergo-ledger.mjs';

export { Ledger, RESERVATION_USD } from './ergo-ledger.mjs';
export const ERGO_MODEL = 'global.amazon.ergo-1.0';
const ENDPOINT = 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1/responses';
const MAX_BYTES = 16 * 1024 * 1024;

export function credential() {
  if (process.env.AWS_BEARER_TOKEN_BEDROCK?.trim()) return process.env.AWS_BEARER_TOKEN_BEDROCK.trim();
  // Never evaluate .env or copy the environment to the worker.
  try {
    const env = readFileSync(join(homedir(), '.hermes', '.env'), 'utf8');
    const match = env.match(/^[ \t]*(?:export[ \t]+)?AWS_BEARER_TOKEN_BEDROCK[ \t]*=[ \t]*["']?([^\s"'#]+)["']?[ \t]*(?:#.*)?$/m);
    return match?.[1];
  } catch {
    return undefined;
  }
}

export function ergoAvailable() {
  return Boolean(credential());
}

function deny(res, status, message) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { message, type: 'rodizio_error' } }));
}

function localTool(tool) {
  if (tool?.type === 'namespace') return Array.isArray(tool.tools) && tool.tools.every(localTool);
  return ['function', 'custom', 'local_shell'].includes(tool?.type);
}

async function readPayload(req) {
  const pieces = [];
  let bytes = 0;
  for await (const chunk of req) {
    if ((bytes += chunk.length) > MAX_BYTES) throw new Error('Pedido muito grande.');
    pieces.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(pieces).toString('utf8'));
  if (data?.model !== ERGO_MODEL || data.input == null || data.background || data.previous_response_id ||
      (data.tools != null && (!Array.isArray(data.tools) || !data.tools.every(localTool)))) {
    throw new Error('Pedido incompatível com o Ergo.');
  }
  // Send only the Responses fields used by this provider. No remote tools,
  // alternate service tiers, saved response state or client-supplied prices.
  const payload = {
    model: ERGO_MODEL, input: data.input, instructions: data.instructions, tools: data.tools,
    tool_choice: data.tool_choice, parallel_tool_calls: data.parallel_tool_calls, text: data.text,
    stream: data.stream === true, store: false, max_output_tokens: MAX_OUTPUT,
    reasoning: { effort: 'medium' },
  };
  return JSON.stringify(payload);
}

// Commit the usage before forwarding the final event. A worker may start its
// next request immediately on receiving response.completed.
async function relayStream(body, res, settle, signal) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > MAX_BYTES) throw new Error();
    let sep;
    while ((sep = /\r?\n\r?\n/.exec(pending))) {
      const block = pending.slice(0, sep.index);
      pending = pending.slice(sep.index + sep[0].length);
      const data = block.split(/\r?\n/).filter(s => s.startsWith('data:')).map(s => s.slice(5).trim()).join('\n');
      if (data && data !== '[DONE]') {
        const event = JSON.parse(data);
        if (['response.completed', 'response.incomplete'].includes(event.type)) settle(event.response?.usage);
        if (['error', 'response.failed'].includes(event.type)) throw new Error();
      }
      if (!res.write(block + '\n\n')) await once(res, 'drain', { signal });
    }
  }
  if ((pending + decoder.decode()).trim()) throw new Error();
}

/**
 * One ephemeral loopback endpoint per approved attempt. No account identifiers,
 * worker headers or inbound credentials are forwarded to Bedrock. The ledger,
 * not the worker, enforces the two independent ceilings on each model request.
 */
export async function startErgoProxy({ ledger, batchId, project, signal, fetchImpl = fetch, apiKey = credential() }) {
  if (!apiKey) throw new Error('Credencial local do Bedrock indisponível.');
  signal?.throwIfAborted();
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const stop = new AbortController();
  let error = null;
  const inflight = new Set();

  async function handle(req, res) {
    const auth = Buffer.from(req.headers.authorization ?? '');
    const host = '127.0.0.1:' + req.socket.localPort;
    if (req.headers.host !== host || req.headers.origin || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return deny(res, 403, 'Acesso recusado.');
    }
    if (req.method !== 'POST' || req.url !== '/v1/responses') return deny(res, 404, 'Rota indisponível.');
    const client = new AbortController();
    res.on('close', () => client.abort());
    const cancel = AbortSignal.any([stop.signal, client.signal, AbortSignal.timeout(300_000)]);
    let payload;
    try {
      payload = await readPayload(req);
    } catch {
      return deny(res, 400, 'Envie um pedido Responses válido do Ergo, somente com ferramentas locais.');
    }
    if (error || cancel.aborted) return deny(res, 409, error || 'Execução encerrada.');
    let id;
    try {
      id = ledger.reserve(batchId, project);
    } catch (e) {
      error = e instanceof BudgetError ? e.message : 'Não foi possível reservar o custo do Ergo.';
      return deny(res, 402, error);
    }
    let settled = false;
    const settle = usage => {
      ledger.settle(id, usage);
      settled = true;
    };
    try {
      const reply = await fetchImpl(ENDPOINT, {
        method: 'POST', redirect: 'error', signal: cancel, body: payload,
        headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
      });
      if (!reply.ok) {
        error = 'O Bedrock retornou HTTP ' + reply.status + '. A reserva foi mantida.';
        await reply.body?.cancel();
        return deny(res, 424, error);
      }
      res.setHeader('cache-control', 'no-store');
      if (reply.headers.get('content-type')?.startsWith('text/event-stream')) {
        res.setHeader('content-type', 'text/event-stream');
        await relayStream(reply.body, res, settle, cancel);
        if (!settled) throw new Error();
        res.end();
      } else {
        const response = await reply.json();
        settle(response?.usage);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(response));
      }
    } catch {
      error ??= settled ? 'A conexão com o Ergo foi interrompida após a medição.' :
        'Custo do Ergo sem confirmação. A reserva foi mantida e novas chamadas foram bloqueadas.';
      deny(res, 424, error);
    }
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
    const job = handle(req, res).catch(() => {
      error ??= 'Falha no intermediário do Ergo.';
      deny(res, 424, error);
    });
    inflight.add(job);
    job.finally(() => inflight.delete(job));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  let closed;
  function close() {
    if (!closed) {
      signal?.removeEventListener('abort', close);
      stop.abort();
      closed = new Promise(resolve => server.close(resolve)).then(() => Promise.allSettled(inflight));
      server.closeAllConnections();
    }
    return closed;
  }
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }
  return { baseUrl, token, close, get error() { return error; } };
}

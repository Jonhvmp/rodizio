import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { crc32 } from 'node:zlib';
import { BudgetError, MAX_OUTPUT } from './ergo-ledger.mjs';
import { ERGO_MODEL } from './ergo.mjs';

const ROOT = 'https://bedrock-runtime.us-east-1.amazonaws.com';
const ROUTE = '/model/' + ERGO_MODEL + '/converse';
const STREAM = 'application/vnd.amazon.eventstream';
const MAX_BYTES = 25 * 1024 * 1024;
const REJECTIONS = new Map([
  [400, 'ValidationException'], [403, 'AccessDeniedException'],
  [404, 'ResourceNotFoundException'], [429, 'ThrottlingException']
]);

function reject(res, status, message, type = 'ValidationException') {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, {
    'content-type': 'application/json', 'x-amzn-errortype': type, 'cache-control': 'no-store'
  });
  res.end(JSON.stringify({ message }));
}

function authenticated(req, secret) {
  if (typeof secret !== 'string' || !secret) return false;
  const expected = Buffer.from('Bearer ' + secret);
  const actual = Buffer.from(req.headers.authorization || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function check(ok) {
  if (!ok) throw new Error('Formato inesperado do Bedrock.');
}

function only(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).every(key => keys.includes(key)));
}

async function readRequest(req) {
  // Restrict this endpoint to Hermes' native Converse calls. Never proxy arbitrary
  // Bedrock features (guardrails, premium tiers, hosted tools, prompt resources).
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    check(size <= MAX_BYTES);
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  only(body, ['messages', 'system', 'toolConfig', 'inferenceConfig']);
  check(Array.isArray(body.messages) && body.messages.length);
  const config = body.inferenceConfig ??= {};
  only(config, ['maxTokens', 'temperature', 'topP', 'stopSequences']);
  const limit = config.maxTokens ?? MAX_OUTPUT;
  check(Number.isSafeInteger(limit) && limit > 0);
  config.maxTokens = Math.min(limit, MAX_OUTPUT);

  let cache = false;
  const block = (item, fields) => {
    only(item, fields);
    check(Object.keys(item).length === 1);
    if (Object.hasOwn(item, 'cachePoint')) {
      only(item.cachePoint, ['type']);
      check(item.cachePoint.type === 'default');
      cache = true;
    }
  };
  for (const item of body.system ?? []) block(item, ['text', 'cachePoint']);
  if (body.toolConfig) {
    only(body.toolConfig, ['tools', 'toolChoice']);
    for (const item of body.toolConfig.tools) block(item, ['toolSpec', 'cachePoint']);
  }
  for (const message of body.messages) {
    only(message, ['role', 'content']);
    for (const item of message.content) {
      block(item, ['text', 'image', 'document', 'toolUse', 'toolResult', 'reasoningContent']);
    }
  }
  return { json: JSON.stringify(body), cache };
}

function normalized(usage, cache) {
  const { inputTokens: fresh, outputTokens: output, totalTokens: total,
    cacheReadInputTokens: read, cacheWriteInputTokens: write } = usage;
  // https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
  // Converse counts new input separately. Cache counters may both be absent
  // without cache points. A partial measurement must not release money.
  const noCache = !cache && read === undefined && write === undefined && !usage.cacheDetails?.length;
  const cached = noCache ? 0 : read;
  const written = noCache ? 0 : write;
  check([fresh, output, total, cached, written].every(n => Number.isSafeInteger(n) && n >= 0));
  if (usage.cacheDetails?.length) {
    let sum = 0;
    for (const detail of usage.cacheDetails) {
      check(Number.isSafeInteger(detail.inputTokens) && detail.inputTokens >= 0);
      sum += detail.inputTokens;
    }
    check(sum === written);
  }
  const input = fresh + cached + written;
  check(total === input + output || total === fresh + output);
  return {
    input_tokens: input, output_tokens: output,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: written }
  };
}

// https://smithy.io/2.0/aws/amazon-eventstream.html
// AWS checks each frame's prelude and entire message with separate CRC32s.
// Buffer one frame at a time. HTTP chunks can split any byte of a frame.
async function* frames(body) {
  const header = Buffer.alloc(12);
  let frame = header, offset = 0;
  for await (const chunk of body) {
    for (let i = 0; i < chunk.length;) {
      const count = Math.min(chunk.length - i, frame.length - offset);
      frame.set(chunk.subarray(i, i + count), offset);
      i += count;
      offset += count;
      if (offset !== frame.length) continue;
      if (frame === header) {
        const length = header.readUInt32BE(0);
        const headers = header.readUInt32BE(4);
        check(crc32(header.subarray(0, 8)) === header.readUInt32BE(8));
        check(headers <= 128 * 1024 && length >= headers + 16 && length <= MAX_BYTES + headers + 16);
        frame = Buffer.allocUnsafe(length);
        header.copy(frame);
      } else {
        check(crc32(frame.subarray(0, -4)) === frame.readUInt32BE(offset - 4));
        yield frame;
        offset = 0;
        frame = header;
      }
    }
  }
  check(offset === 0);
}

function event(frame) {
  // Bedrock ConverseStream events use UTF-8 string headers (type 7).
  const end = 12 + frame.readUInt32BE(4);
  const headers = Object.create(null);
  for (let i = 12; i < end;) {
    const nameLength = frame[i++];
    check(nameLength && i + nameLength + 3 <= end);
    const name = frame.toString('utf8', i, i + nameLength);
    i += nameLength;
    check(frame[i++] === 7 && !Object.hasOwn(headers, name));
    const length = frame.readUInt16BE(i);
    i += 2;
    check(i + length <= end);
    headers[name] = frame.toString('utf8', i, i + length);
    i += length;
  }
  check(headers[':message-type'] === 'event' && headers[':event-type']);
  return headers[':event-type'] === 'metadata'
    ? JSON.parse(frame.toString('utf8', end, frame.length - 4)) : null;
}

async function relay(upstream, res, signal, settle) {
  let last;
  for await (const frame of frames(upstream.body)) {
    check(!last);
    const metadata = event(frame);
    if (metadata) {
      last = { frame, metadata };
      continue;
    }
    if (!res.write(frame)) await once(res, 'drain', { signal });
  }
  check(last);
  settle(last.metadata.usage);
  res.end(last.frame);
}

export async function handleConverse(req, res, { ledger, enabled, secret, credential, fetchImpl = fetch }) {
  if (!authenticated(req, secret)) return reject(res, 403, 'Acesso local recusado.', 'AccessDeniedException');
  const streaming = req.url === ROUTE + '-stream';
  if (req.method !== 'POST' || (!streaming && req.url !== ROUTE))
    return reject(res, 400, 'Somente o perfil global do Ergo está habilitado.');
  let input;
  try {
    input = await readRequest(req);
  } catch {
    req.resume();
    return reject(res, 400, 'Pedido inválido ou recurso do Bedrock não permitido.');
  }

  const client = new AbortController();
  const signal = AbortSignal.any([client.signal, AbortSignal.timeout(300_000)]);
  res.once('close', () => client.abort());
  try {
    if (res.destroyed) return;
    if (!enabled()) return reject(res, 403, 'Ergo desligado no Rodízio.', 'AccessDeniedException');
    const token = credential();
    if (!token)
      return reject(res, 403, 'Credencial do Bedrock indisponível.', 'AccessDeniedException');
    const id = ledger.reserveHermes();
    const upstream = await fetchImpl(ROOT + req.url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: input.json
    });
    if (upstream.status !== 200) {
      const type = upstream.headers.get('x-amzn-errortype')?.split(':')[0];
      await upstream.body?.cancel();
      if (type && REJECTIONS.get(upstream.status) === type) {
        ledger.releaseRejected(id);
        return reject(res, upstream.status, 'Pedido recusado pelo Bedrock (' + type + ').', type);
      }
      throw new Error('Resposta inconclusiva.');
    }
    const settle = usage => ledger.settle(id, normalized(usage, input.cache));
    res.setHeader('cache-control', 'no-store');
    if (streaming) {
      check(upstream.headers.get('content-type')?.split(';')[0] === STREAM);
      res.setHeader('content-type', STREAM);
      await relay(upstream, res, signal, settle);
    } else {
      const result = await upstream.json();
      settle(result.usage);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(result));
    }
  } catch (error) {
    if (error instanceof BudgetError)
      return reject(res, 403, 'Saldo mensal insuficiente no Rodízio.', 'AccessDeniedException');
    // Do not expose provider errors or elicit SDK retries after an ambiguous send.
    return reject(res, 400, 'Falha ao confirmar o consumo do Ergo. Confira as reservas do Rodízio.');
  }
}

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeJsonAtomic } from '../util.mjs';
import { Meters, newCodexPath } from './meters.mjs';
import { Ledger, ergoAvailable } from './ergo.mjs';
import { Queue } from './queue.mjs';
import { Governor, SAMPLE_MS } from './resources.mjs';
import { openUnit } from './unit.mjs';
import { createWorker } from './workers.mjs';
import { telegramBridge, telegramConfig } from './telegram.mjs';
import { serveHermes } from './hermes.mjs';
import { GcpLedger } from './gcp-ledger.mjs';
import { withGcp, GCP_MODELS } from './gcp.mjs';
import { mcpHandler } from './mcp.mjs';

function desktop(title, text) {
  spawn('/usr/bin/notify-send', ['--app-name=Rodízio', '--', title, text.replace(/[<>]/g, '')],
    { stdio: 'ignore' }).on('error', () => {}).unref();
}

function send(res, status, value) {
  const html = typeof value === 'string';
  res.writeHead(status, {
    'Content-Type': (html ? 'text/html' : 'application/json') + '; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(html ? value : JSON.stringify(value));
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('Envie JSON.');
  let data = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 256000) throw new Error('Pedido muito longo.');
  }
  try { return JSON.parse(data); } catch { throw new Error('JSON inválido.'); }
}

async function openTerminal(args) {
  const terminal = '/usr/bin/gnome-terminal';
  fs.accessSync(terminal, fs.constants.X_OK);
  const launcher = spawn(terminal, ['--', process.execPath, process.argv[1], ...args], { stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    launcher.on('error', reject);
    launcher.on('close', c => c === 0 ? resolve() : reject(new Error('Abra o login pelo terminal.')));
  });
}

export async function start({ home, notify = desktop, meters = new Meters(home, { notify }), run, port = 0,
  auto = true, canUseErgo = ergoAvailable, terminal = openTerminal } = {}) {
  const page = fs.readFileSync(new URL('../../web/fila.html', import.meta.url), 'utf8');
  const panel = path.join(home, 'panel.json');
  const saved = fs.existsSync(panel) ? JSON.parse(fs.readFileSync(panel, 'utf8')) : {};
  const token = /^[a-f0-9]{64}$/.test(saved.token) ? saved.token : randomBytes(32).toString('hex');
  const ledger = new Ledger(home);
  const gcp = new GcpLedger(home);
  // Google Cloud accounts join the subscription list for the queue and the workers.
  const accounts = withGcp(meters, gcp);
  let poll, due, sampling, closing = false, refreshJob;
  function refresh() {
    if (!refreshJob) refreshJob = meters.refresh().finally(() => { refreshJob = null; });
    return refreshJob;
  }
  let telegram;
  const queue = new Queue({ home, meters: accounts, ledger, notify, refresh, canUseErgo,
    governor: run ? undefined : new Governor(home), unitFactory:run ? undefined : openUnit,
    onBatch: b => queueMicrotask(() => telegram?.notify(b)),
    run: run ?? createWorker({ meters: accounts, ledger, gcp }) });
  telegram = telegramBridge(telegramConfig(home), queue);
  const hermes = await serveHermes(home, ledger, () => !closing && queue.data.enabled);

  function kick(delay = 0) {
    if (!auto || closing) return;
    clearTimeout(due);
    due = setTimeout(async () => {
      try {
        await queue.tick();
        const b = ledger.summary();
        const high = b.limit > 0 && [0.9, 0.75, 0.5].find(t => b.spent + b.reserved >= t * b.limit);
        if (high && queue.data.warning !== b.month + '-' + high) {
          queue.data.warning = b.month + '-' + high;
          const msg = 'Uso e reservas do Ergo atingiram ' + Math.round(high * 100) + '% do orçamento mensal.';
          queue.event(msg);
          notify('Rodízio', msg);
        }
      } catch (err) {
        queue.data.paused = true;
        queue.event('Fila pausada por falha interna. Confira o serviço.');
        console.error(err.name, 'falha no processamento da fila');
      }
    }, delay);
  }

  const mcp = mcpHandler({ queue, kick: () => kick() });
  const server = http.createServer(async (req, res) => {
    const host = '127.0.0.1:' + server.address()?.port;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host))
      return send(res, 403, { erro: 'Origem recusada.' });
    const route = req.url.split('?')[0];
    if (req.method === 'GET' && route === '/') return send(res, 200, page);
    if (route === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (req.method === 'POST' && route === '/api/telegram') {
      if (req.headers.origin || !telegram.authorized(req.headers['x-rodizio-telegram']))
        return send(res, 403, { erro: 'Comando não autorizado.' });
      try {
        const data = await body(req);
        const text = telegram.command(data);
        if (data.command === 'raprovar') kick();
        return send(res, 200, { text });
      } catch { return send(res, 400, { erro: 'Confira o lote no painel.' }); }
    }
    // The chat reaches /mcp only through the local bridge: no page in a browser, not even the panel's own.
    if (route === '/mcp' && req.headers.origin) return send(res, 403, { erro: 'Origem recusada.' });
    const given = Buffer.from(req.headers['x-rodizio-token'] || '');
    if (given.length !== token.length || !timingSafeEqual(given, Buffer.from(token)))
      return send(res, 401, { erro: 'Abra novamente com rodizio painel.' });
    try {
      if (req.method === 'GET' && route === '/api/state') {
        const view = queue.view();
        const spend = gcp.batchTotals();
        return send(res, 200, { ...view, batches: view.batches.map(b => spend[b.id] ? { ...b, gcp: spend[b.id] } : b),
          gcp: { ...gcp.summary(), models: GCP_MODELS }, hermes: Boolean(hermes), refreshing: Boolean(refreshJob) });
      }
      if (req.method === 'POST' && route === '/mcp') {
        const answer = mcp(await body(req));
        if (!answer) { res.writeHead(202, { 'Cache-Control': 'no-store' }); res.end(); return; }
        return send(res, 200, answer);
      }
      if (req.method === 'POST' && route === '/api/action') {
        const data = await body(req);
        if (['approve', 'settings', 'retry', 'login','revise','correct','feedback','gcp-account'].includes(data.action) && req.headers.origin !== 'http://' + host)
          return send(res, 403, { erro: 'Confirme no painel local.' });
        if (data.action === 'gcp-account') {
          // A monthly ceiling authorizes spending: only the panel or an interactive terminal sets it.
          const saved = gcp.save({ alias: data.alias, project: data.project, region: data.region || 'global', model: data.model,
            monthly: data.limit, credentials: data.credentials || null });
          queue.event('Conta ' + saved.id + ' salva · ' + saved.model + ' · teto mensal de US$ ' + saved.limit.toFixed(2) + '.');
          kick();
          return send(res, 200, { ok: true, id: saved.id });
        }
        if (data.action === 'login') {
          const id = data.profile;
          const provider = data.provider ?? 'claude';
          if (!['codex', 'claude'].includes(provider)) throw new Error('Provedor de conta inválido.');
          if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id) || ['principal', 'codex', 'ergo'].includes(id))
            throw new Error('Apelido de perfil inválido.');
          if (queue.active) throw new Error('Aguarde o fim da etapa atual para entrar.');
          if (provider === 'codex') newCodexPath(home, id);
          await terminal(['contas', provider === 'codex' ? 'adicionar-gpt' : 'adicionar', id]);
          return send(res, 200, { ok: true });
        }
        if (data.action === 'refresh') {
          await refresh();
          kick();
          return send(res, 200, { ok: true });
        }
        const response = queue.action(data, !req.headers.origin);
        if (response?.automatic || ['approve','resume','retry','settings','correct','parallel','rerunReview','resumeAfterCrash'].includes(data.action)) kick();
        return send(res, 200, { ok: true, ...response });
      }
      return send(res, 404, { erro: 'Rota desconhecida.' });
    } catch (err) { return send(res, 400, { erro: err.message.slice(0, 400) }); }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  await new Promise((resolve, reject) => {
    const preferred = port || (Number.isInteger(saved.port) ? saved.port : 0);
    server.once('error', err => {
      if (port || !preferred || err.code !== 'EADDRINUSE') return reject(err);
      server.once('error', reject);
      server.listen(0, '127.0.0.1');
    });
    server.listen(preferred, '127.0.0.1', resolve);
  });
  const config = { port: server.address().port, token };
  writeJsonAtomic(path.join(home, 'panel.json'), config);
  queue.sample();
  if (auto) {
    sampling = setInterval(() => {
      queue.sample();
      if (!queue.data.paused && !queue.busy && queue.jobs.size < queue.limit) kick();
    }, SAMPLE_MS);
    const update = () => {
      if (queue.governor?.reason || queue.governor?.metrics?.heavyWaiting) return;
      return refresh().then(() => kick(), () => notify('Rodízio', 'Falha na leitura das cotas.'));
    };
    poll = setInterval(update, 900_000);
    update();
  }
  return { config, queue, close: async () => {
    closing = true;
    clearInterval(poll);
    clearInterval(sampling);
    clearTimeout(due);
    await queue.shutdown();
    await Promise.all([server, hermes].filter(Boolean).map(listener => new Promise(resolve => listener.close(resolve))));
    await refreshJob?.catch(() => {});
    ledger.close();
    gcp.close();
  } };
}

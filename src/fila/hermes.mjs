import fs from 'node:fs';
import https from 'node:https';
import { rootCertificates } from 'node:tls';
import { createHash, X509Certificate } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { writeJsonAtomic } from '../util.mjs';
import { Ledger, credential } from './ergo.mjs';
import { handleConverse } from './converse.mjs';

const marker = '# Rodizio Hermes v1';
const end = '# /Rodizio Hermes';
const ip = '127.0.0.1';
const paths = (home, base = os.homedir()) => ({
  config: path.join(home, 'hermes.json'),
  env: path.join(base, '.hermes', '.env'),
  db: path.join(base, '.hermes', 'state.db'),
  skill: path.join(base, '.hermes', 'skills', 'rodizio'),
  source: path.join(home, 'app', 'skills', 'rodizio'),
  cert: path.join(home, 'bedrock.crt'),
  key: path.join(home, 'bedrock.key'),
  bundle: path.join(home, 'bedrock-ca.pem')
});

export function hermesSetting(home) {
  const { config } = paths(home);
  if (!fs.existsSync(config)) return null;
  const { port } = JSON.parse(fs.readFileSync(config, 'utf8'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Porta local do Hermes inválida.');
  return { port };
}

function block(p, port) {
  return [marker, 'AWS_ENDPOINT_URL_BEDROCK_RUNTIME=https://' + ip + ':' + port,
    'AWS_CA_BUNDLE="' + p.bundle + '"', end, ''].join('\n');
}

function savePrivate(file, data) {
  const tmp = file + '.rodizio-' + process.pid;
  fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function fileDigest(dir) {
  const hash = createHash('sha256');
  for (const name of ['SKILL.md', 'LICENSE']) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      if (!fs.lstatSync(file).isFile()) throw new Error('Arquivo inesperado na skill do Hermes.');
      hash.update(name).update(fs.readFileSync(file));
    }
  }
  return hash.digest('hex');
}

function checkSkill(p) {
  const file = fs.lstatSync(p.skill, { throwIfNoEntry: false });
  if (!file) return;
  if (file.isSymbolicLink() && fs.readlinkSync(p.skill) === p.source) return;
  const receipt = path.join(p.skill, '.rodizio');
  if (file.isDirectory() && fs.existsSync(receipt) &&
      fs.readFileSync(receipt, 'utf8') === fileDigest(p.skill)) return;
  throw new Error('Outra skill rodizio ou edições locais no Hermes. Instalação preservada.');
}

function installSkill(p) {
  // Hermes flags skill content outside its trusted root, including symlinks.
  checkSkill(p);
  const target = fs.lstatSync(p.skill, { throwIfNoEntry: false });
  if (target?.isSymbolicLink()) fs.unlinkSync(p.skill);
  fs.mkdirSync(p.skill, { recursive: true, mode: 0o700 });
  for (const name of ['SKILL.md', 'LICENSE']) {
    const source = path.join(p.source, name);
    if (fs.existsSync(source)) savePrivate(path.join(p.skill, name), fs.readFileSync(source));
  }
  savePrivate(path.join(p.skill, '.rodizio'), fileDigest(p.skill));
}

export function syncHermesSkill(home) {
  const p = paths(home);
  if (fs.existsSync(p.config) && JSON.parse(fs.readFileSync(p.config, 'utf8')).active) installSkill(p);
}

function certificate(p) {
  const reusable = fs.existsSync(p.key) && fs.existsSync(p.cert) &&
    Date.parse(new X509Certificate(fs.readFileSync(p.cert)).validTo) > Date.now() + 30 * 86400000;
  if (!reusable) {
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '730',
      '-subj', '/CN=Rodizio local', '-addext', 'subjectAltName=IP:' + ip,
      '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
      '-keyout', p.key, '-out', p.cert], { stdio: 'ignore' });
    fs.chmodSync(p.key, 0o600);
  }
  savePrivate(p.bundle, [...rootCertificates, fs.readFileSync(p.cert, 'utf8')].join('\n'));
}

export function previousUsage(file, month) {
  if (!fs.existsSync(file)) return { fresh: 0, output: 0, read: 0, write: 0 };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`
      SELECT coalesce(sum(input_tokens),0) fresh, coalesce(sum(output_tokens),0) output,
             coalesce(sum(cache_read_tokens),0) read, coalesce(sum(cache_write_tokens),0) write
      FROM sessions WHERE model='global.amazon.ergo-1.0' AND billing_provider='bedrock'
      AND strftime('%Y-%m',started_at,'unixepoch')=?
    `).get(month);
  } finally { db.close(); }
}

// Prepare the listener first. Change the SDK endpoint only after the service proves it owns the key.
export function prepareHermes(home, { base, port = 24379 } = {}) {
  const p = paths(home, base);
  fs.accessSync(path.join(p.source, 'SKILL.md'), fs.constants.R_OK);
  if (!fs.existsSync(p.env) || !fs.lstatSync(p.env).isFile()) throw new Error('Confira a instalação do Hermes.');
  const old = hermesSetting(home);
  if (old) port = old.port;
  const env = fs.readFileSync(p.env, 'utf8');
  const rest = env.replace(block(p, port), '');
  if (rest.includes(marker) || /^\s*(?:export\s+)?AWS_(?:ENDPOINT_URL(?:_BEDROCK_RUNTIME)?|CA_BUNDLE|IGNORE_CONFIGURED_ENDPOINT_URLS)\s*=/m.test(rest))
    throw new Error('O Hermes já tem ajustes de endpoint ou certificados da AWS. Configuração preservada.');
  if (!/^\s*(?:export\s+)?AWS_BEARER_TOKEN_BEDROCK\s*=\s*\S+/m.test(env))
    throw new Error('Configure o Bedrock no Hermes antes de integrar.');
  fs.mkdirSync(path.dirname(p.skill), { recursive: true, mode: 0o700 });
  checkSkill(p);
  const month = new Date().toISOString().slice(0, 7);
  const activated = old && JSON.parse(fs.readFileSync(p.config, 'utf8')).active;
  const usage = !activated && previousUsage(p.db, month);
  certificate(p);
  writeJsonAtomic(p.config, { port, active: Boolean(activated) });
  return async function activate() {
    const response = await probeHermes(home);
    if (response !== port) throw new Error('O endpoint local do Hermes não respondeu.');
    if (env !== fs.readFileSync(p.env, 'utf8')) throw new Error('O Hermes alterou a configuração. Tente novamente.');
    const ledger = new Ledger(home);
    try {
      installSkill(p);
      if (usage) ledger.importHermes(month, usage);
      if (!env.includes(marker)) savePrivate(p.env, env + (env.endsWith('\n') ? '' : '\n') + block(p, port));
      writeJsonAtomic(p.config, { port, active: true });
      return ledger.summary();
    } finally { ledger.close(); }
  };
}

export function removeHermes(home, { base } = {}) {
  const p = paths(home, base);
  const conf = hermesSetting(home);
  if (!conf) return;
  const env = fs.readFileSync(p.env, 'utf8');
  const next = env.replace(block(p, conf.port), '');
  if (next.includes(marker)) throw new Error('O bloco do Hermes foi editado. Confira o endpoint antes de remover.');
  checkSkill(p);
  if (next !== env) savePrivate(p.env, next);
  const file = fs.lstatSync(p.skill, { throwIfNoEntry: false });
  if (file?.isSymbolicLink()) fs.unlinkSync(p.skill);
  else if (file) {
    for (const name of ['SKILL.md', 'LICENSE', '.rodizio']) fs.rmSync(path.join(p.skill, name), { force: true });
    if (fs.readdirSync(p.skill).length === 0) fs.rmdirSync(p.skill);
  }
  fs.unlinkSync(p.config);
}

export function probeHermes(home) {
  const { port } = hermesSetting(home);
  return new Promise((resolve, reject) => {
    const req = https.get({ hostname: ip, port, path: '/ready', ca: fs.readFileSync(paths(home).cert),
      agent: false, timeout: 3000 }, res => {
      res.resume();
      if (res.statusCode === 204) resolve(port);
      else reject(new Error('Falha na verificação do Hermes.'));
    });
    req.on('timeout', () => req.destroy(new Error('Hermes indisponível.')));
    req.on('error', reject);
  });
}

export async function serveHermes(home, ledger, enabled, { secret = credential(), fetchImpl } = {}) {
  const setting = hermesSetting(home);
  if (!setting) return;
  const { key, cert } = paths(home);
  const { port } = setting;
  const listener = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    async (req, res) => {
      if (req.headers.host !== ip + ':' + port || req.headers.origin) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/ready') {
        res.writeHead(204).end();
        return;
      }
      try {
        if (!secret) { res.writeHead(503).end(); return; }
        await handleConverse(req, res, { ledger, enabled, secret, credential: () => secret, fetchImpl });
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      }
    });
  listener.requestTimeout = 60000;
  listener.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(port, ip, resolve);
  });
  return listener;
}

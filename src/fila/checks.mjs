// Declared checks: approved with the batch, run by the Rodízio inside the step, never by the worker's word.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { testBox, passedCount, commandFits } from './validation.mjs';
import { checkSpec, failureKey, relative, TEST_FILE } from './checkspec.mjs';
import { git } from './workspace.mjs';

export { checkSpec, failureKey };
const digest = content => createHash('sha256').update(content).digest('hex');
const run = promisify(execFile);
export const DATABASE_URL = 'postgresql://rodizio_test@/rodizio_test?host=/db';
const IMAGE = 'docker.io/pgvector/pgvector:pg16';

const tail = result => stripVTControlCharacters(String(result.stdout ?? '') + '\n' + String(result.stderr ?? '')).trim().slice(-3000);

// Disposable Postgres for tests only: Podman, no network, data in memory, reachable through one socket folder.
export const podmanDatabase = {
  async start(folder, signal) {
    const socket = fs.mkdtempSync(path.join(folder, 'pg-'));
    fs.chmodSync(socket, 0o700);
    const name = 'rodizio-db-' + randomBytes(6).toString('hex');
    const pod = (...args) => run('/usr/bin/podman', args, { timeout: 60000, signal, encoding: 'utf8' });
    await pod('run', '--pull=never', '--rm', '--detach', '--name', name, '--network=none', '--memory=768m', '--cpus=1',
      '--pids-limit=200', '--tmpfs', '/var/lib/postgresql/data:rw,size=512M', '--volume', socket + ':/var/run/postgresql:Z',
      '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', 'POSTGRES_DB=rodizio_test', '-e', 'POSTGRES_USER=rodizio_test',
      IMAGE, 'postgres', '-c', 'listen_addresses=', '-c', 'shared_buffers=48MB', '-c', 'fsync=off');
    const stop = async () => {
      await pod('rm', '-f', '-t', '2', name).catch(() => {});
      await run('/usr/bin/podman', ['unshare', 'rm', '-rf', socket], { timeout: 30000 }).catch(() => {});
    };
    try {
      for (let n = 0; n < 40; n++) {
        signal?.throwIfAborted();
        try {
          const [{ stdout: answer }, { stdout: logs, stderr }] = await Promise.all([
            pod('exec', name, 'psql', '-X', '-At', '-U', 'rodizio_test', '-d', 'rodizio_test', '-c', 'SELECT current_database()'),
            pod('logs', name)]);
          if (answer.trim() === 'rodizio_test' && (logs + stderr).includes('init process complete')) return { socket, stop };
        } catch { /* still starting */ }
        await sleep(1000, undefined, { signal });
      }
      throw new Error('O banco de teste não ficou pronto em 40 s.');
    } catch (error) {
      await stop();
      throw error;
    }
  },
};

// Test files each runner picks up when a check asks for the tests the step created or changed.
const TESTS = {
  pytest: /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/,
  vitest: /\.test\.(?:[cm]?ts|tsx|jsx)$/,
  bun: /\.test\.[cm]?[jt]sx?$/,
  node: /\.test\.[cm]?js$/,
};

// Created or changed tests under the check folder, read from the copy's own Git state (deletions left out).
export function changedTests(dir, check) {
  const list = (...args) => git(dir, ...args).toString().split('\0').filter(Boolean);
  const names = [...list('diff', '-z', '--name-only', '--diff-filter=d', 'HEAD'),
    ...list('ls-files', '-z', '--others', '--exclude-standard')];
  const prefix = check.cwd === '.' ? '' : check.cwd.replace(/\/+$/, '') + '/';
  return [...new Set(names)].filter(name => name.startsWith(prefix) && TESTS[check.runner].test(name))
    .map(name => name.slice(prefix.length))
    .filter(name => relative(name) && TEST_FILE.test(name) && !check.exclude?.includes(name)).sort();
}

// Split a list of tests into runs whose command fits the sandbox limit.
function groups(check, files) {
  const out = [];
  for (const file of files) {
    const last = out.at(-1);
    if (last && commandFits(check.cwd, check.runner, [...last, file])) last.push(file);
    else out.push([file]);
  }
  return out;
}

export async function runChecks({ batch, checks, out, launch, database = podmanDatabase, signal }) {
  const folder = path.join(out, 'verificacoes');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const tests = [], failed = [];
  let db;
  const runOne = async (check, file) => {
    let task;
    try { task = testBox(batch, batch.dir, check); }
    catch (error) { failed.push({ name: check.name, code: null, tail: error.message }); return; }
    const args = [...task.box.args], env = { ...task.box.env, ...check.env };
    if (check.services.includes('postgres')) {
      db ??= await database.start(folder, signal);
      args.push('--ro-bind', db.socket, '/db');
      Object.assign(env, { PGHOST: '/db', PGUSER: 'rodizio_test', PGDATABASE: 'rodizio_test' });
      env.DATABASE_URL = check.env.DATABASE_URL ?? DATABASE_URL;
    }
    if (check.setup) {
      const command = ['/opt/venv/bin/python', '-B', '-m', ...check.setup];
      const prepared = await launch({ args, env }, command, '', signal);
      fs.writeFileSync(path.join(folder, file + '-preparo.json'),
        JSON.stringify({ check, command, code: prepared.code, stdout: prepared.stdout, stderr: prepared.stderr }), { mode: 0o600 });
      if (prepared.code !== 0) {
        failed.push({ name: check.name + ' (preparo)', code: prepared.code, tail: tail(prepared) || 'O preparo falhou sem saída.' });
        return;
      }
    }
    const result = await launch({ args, env }, task.command, task.input, signal);
    const log = JSON.stringify({ check, command: task.command, code: result.code, stdout: result.stdout, stderr: result.stderr });
    fs.writeFileSync(path.join(folder, file + '.json'), log, { mode: 0o600 });
    const count = passedCount(check.runner, result);
    if (count) tests.push(check.name + ': ' + task.command.join(' ') + ' em ' + check.cwd +
      ' retornou 0. Casos aprovados, ' + count + '. SHA256 ' + digest(log));
    else failed.push({ name: check.name, code: result.code, tail: tail(result) || 'Nenhum caso aprovado.' });
  };
  try {
    for (const [index, raw] of checks.entries()) {
      signal?.throwIfAborted();
      const check = checkSpec(raw);
      const file = String(index + 1).padStart(2, '0');
      if (!check.changed) { await runOne(check, file); continue; }
      let files;
      try { files = [...new Set([...check.files, ...changedTests(batch.dir, check)])]; }
      catch { failed.push({ name: check.name, code: null, tail: 'Não foi possível listar os testes alterados na cópia.' }); continue; }
      if (!files.length) {
        failed.push({ name: check.name, code: 1, tail: 'A etapa não criou nem alterou testes ' + check.runner + ' em ' + check.cwd +
          '. Crie ou altere os testes do que você mudou nesta etapa.' });
        continue;
      }
      const parts = groups(check, files);
      for (const [i, part] of parts.entries()) {
        signal?.throwIfAborted();
        const name = parts.length > 1 ? check.name + ' (' + (i + 1) + '/' + parts.length + ')' : check.name;
        await runOne({ ...check, name, files: part }, parts.length > 1 ? file + '-' + (i + 1) : file);
      }
    }
  } finally {
    await db?.stop();
  }
  return { ok: !failed.length, tests, failed, fingerprint: failureKey(failed), folder };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Meters, claudeReport, codexReport, login } from '../src/fila/meters.mjs';

const initial = Date.UTC(2026, 11, 14, 15);
const reset = initial + 24 * 3600_000;
const minute = 60_000;
const week = (percent, when = reset) => ({ kind: 'weekly_all', percent, resets_at: new Date(when).toISOString() });
const session = percent => ({ kind: 'session', percent, resets_at: new Date(initial + 4 * 3600_000).toISOString() });
const claude = (limits, at = initial, extra = false) => claudeReport({
  rate_limits: { limits, extra_usage: { is_enabled: extra } },
}, at);
const codex = (value, at = initial) => codexReport({
  rateLimitsByLimitId: {
    codex: { primary: { usedPercent: value, resetsAt: reset / 1000, windowDurationMins: 10080 }, secondary: null },
    codex_other: { primary: { usedPercent: 100 } },
  },
}, at);

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rodizio-meters-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = { now: initial, alerts: [], claude: () => claude([week(15), session(10)]), codex: () => codex(9) };
  data.make = () => new Meters(home, {
    now: () => data.now,
    notify: (...args) => data.alerts.push(args),
    claude: (...args) => data.claude(...args),
    codex: (...args) => data.codex(...args),
  });
  data.home = home;
  data.m = data.make();
  return data;
}

test('quota monitor starts unknown, discovers isolated profile directories and rejects symlinks or reserved ids', async t => {
  const { home, m } = setup(t);
  assert.deepEqual(m.view().map(p => [p.id, p.state]), [['principal', 'unknown'], ['codex', 'unknown']]);
  const secondary = path.join(home, 'profiles', 'reserva');
  fs.mkdirSync(secondary, { recursive: true });
  fs.symlinkSync(secondary, path.join(home, 'profiles', 'link'));
  assert.deepEqual(m.view().map(p => p.id), ['principal', 'reserva', 'codex']);
  assert.equal(m.profileDir('reserva'), secondary);
  assert.equal(m.profileDir('principal'), path.join(os.homedir(), '.claude'));
  for (const id of ['../bad', 'codex', 'ergo', 'link', 'missing']) assert.throws(() => m.profileDir(id));
  for (const id of ['principal', '../bad', 'codex', 'link']) await assert.rejects(login(home, id));
});

test('reserves are inclusive, window order can vary, no fabricated session or secondary usage', async t => {
  const data = setup(t);
  data.claude = () => claude([week(100), { ...week(13), kind: 'weekly_scoped', scope: { model: { display_name: 'Opus' } } }]);
  let [a, b] = await data.m.refresh();
  assert.deepEqual(a.windows.map(w => w.used), [100, 13]);
  assert.equal(a.state, 'limit');
  assert.match(a.windows[1].label, /Opus/);
  assert.equal(b.state, 'ready');
  assert.deepEqual(b.windows.map(w => w.used), [9]);
  assert.equal(b.windows[0].resetsAt, reset);
  data.claude = () => claude([session(70), week(69.5)]);
  data.codex = () => codex(85);
  assert.deepEqual((await data.m.refresh()).map(p => p.state), ['limit', 'limit']);
  data.claude = () => claude([week(69.5), session(65)]);
  data.codex = () => codex(84);
  assert.deepEqual((await data.m.refresh()).map(p => p.state), ['ready', 'ready']);
});

test('read errors, stale samples, scoped exhaustion or extra usage never unlock a paid fallback', async t => {
  const data = setup(t);
  const [first] = await data.m.refresh();
  data.claude = () => { throw new Error('sensitive debug output'); };
  data.codex = () => codexReport(null, initial);
  let result = await data.m.refresh();
  assert.equal(result[0].at, first.at);
  assert.equal(result[0].windows[0].used, 15);
  assert.ok(result.every(p => p.state === 'unknown'));
  assert.ok(data.make().view().every(p => p.state === 'unknown'));
  assert.doesNotMatch(fs.readFileSync(path.join(data.home, 'meters.json'), 'utf8'), /sensitive debug output/);
  data.claude = () => claude([week(100)], initial, true);
  assert.equal((await data.m.refresh())[0].state, 'unknown');
  data.claude = () => claude([week(15), { ...week(85), kind: 'weekly_scoped' }]);
  assert.equal((await data.m.refresh())[0].state, 'unknown');
  data.claude = () => claude([week(70)]);
  assert.equal((await data.m.refresh())[0].state, 'limit');
  data.now += 16 * minute + 1;
  assert.equal(data.m.view()[0].state, 'unknown');
});

test('malformed, expired and unmeasured quotas never count as free', async t => {
  for (const value of [null, -1, 120, NaN, '10']) {
    assert.throws(() => claude([week(value)]));
    assert.throws(() => codex(value));
  }
  assert.throws(() => claude([week(3, initial - 1)]));
  assert.throws(() => claude([session(1)]));
  assert.throws(() => claude([]));
  assert.throws(() => codexReport({ rateLimitsByLimitId: { codex_other: {} } }, initial));
  const data = setup(t);
  data.claude = () => claude([week(20, initial + minute)]);
  await data.m.refresh();
  data.now += minute;
  assert.equal(data.m.view()[0].state, 'unknown');
});

test('a renovação que oscila alguns milissegundos entre leituras não repete o aviso', async t => {
  const data = setup(t);
  let jitter = 0;
  data.claude = () => claude([week(100, reset + (jitter += 7))]);
  for (let i = 0; i < 4; i++) {
    data.now += minute;
    await data.m.refresh();
  }
  await data.make().refresh();
  assert.deepEqual(data.alerts, [['Principal · Semana', 'Cota esgotada. A fila espera a renovação sozinha.']]);
});

test('só a cota semanal esgotada avisa, uma vez por semana', async t => {
  const data = setup(t);
  for (const used of [70, 85, 95]) {
    data.claude = () => claude([week(used), session(100)]);
    data.codex = () => codex(used);
    await data.m.refresh();
  }
  assert.deepEqual(data.alerts, []);
  data.codex = () => codex(100);
  await data.m.refresh();
  assert.deepEqual(data.alerts, [['Codex · Semana', 'Cota esgotada. A fila espera a renovação sozinha.']]);
  data.now = reset + minute;
  data.codex = () => codexReport({ rateLimitsByLimitId: { codex: { primary:
    { usedPercent: 100, resetsAt: (reset + 7 * 86400_000) / 1000, windowDurationMins: 10080 }, secondary: null } } }, data.now);
  data.claude = () => claude([week(100, reset + 7 * 86400_000)], data.now);
  await data.m.refresh();
  assert.equal(data.alerts.length, 3);
  assert.deepEqual(data.alerts.slice(1).map(a => a[0]).sort(), ['Codex · Semana', 'Principal · Semana']);
});

test('isolated accounts do not share samples, repeated alerts or forecasts', async t => {
  const data = setup(t);
  fs.mkdirSync(path.join(data.home, 'profiles', 'reserva'), { recursive: true });
  const seen = [];
  data.claude = (_cwd, dir) => {
    seen.push(path.basename(dir));
    return dir.endsWith('reserva') ? claude([week(100)]) : claude([week(10)]);
  };
  await Promise.all([data.m.refresh(), data.m.refresh()]);
  assert.deepEqual(seen, ['.claude', 'reserva']);
  assert.deepEqual(data.alerts, [['reserva · Semana', 'Cota esgotada. A fila espera a renovação sozinha.']]);
  const reloaded = data.make();
  await reloaded.refresh();
  assert.equal(data.alerts.length, 1);
  data.now += 45 * minute;
  data.claude = (_cwd, dir) => claude([week(dir.endsWith('reserva') ? 96 : 25)], data.now);
  const [a, b] = await reloaded.refresh();
  assert.match(a.windows[0].forecast, /Reserva em/);
  assert.equal(b.windows[0].forecast, undefined);
  assert.equal(data.alerts.length, 1);
  assert.equal(a.history.at(-1).used, 25);
  assert.equal(b.history.at(-1).used, 96);
  data.now += 45 * minute;
  data.claude = () => ({ ...claude([week(55)], data.now), email: 'outra@example.com', accessToken: 'not-for-disk' });
  const [switched] = await reloaded.refresh();
  assert.equal(switched.history.length, 1);
  assert.equal(switched.windows[0].forecast, undefined);
  assert.doesNotMatch(fs.readFileSync(path.join(data.home, 'meters.json'), 'utf8'), /not-for-disk/);
  assert.equal(fs.statSync(path.join(data.home, 'meters.json')).mode & 0o777, 0o600);
});

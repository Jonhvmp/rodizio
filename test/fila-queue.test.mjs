import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const [major, minor] = process.versions.node.split('.').map(Number);
const supported = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13);
const integration = supported ? test : test.skip;
const { Queue, route } = supported ? await import('../src/fila/queue.mjs') : {};
const { Ledger } = supported ? await import('../src/fila/ergo.mjs') : {};

const modelInfo = [{ model:'gpt-6.2-sol', efforts:['medium'] }, { model:'gpt-6-luna', efforts:['high'] }];
const proof = JSON.stringify({summary:'feito', checks:[{ok:true,evidence:'a'}], files:[],pending:[],decisions:[],tests:['verificado']});
function setup(t, run = async () => ({ ok: true, message: proof })) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fila-test-'));
  const project = path.join(home, 'projeto com espaço');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git', ['-c','core.hooksPath=/dev/null',...args], { cwd: project, stdio: 'ignore' });
  git('init');
  fs.writeFileSync(path.join(project, 'a'), 'original');
  git('add','a');
  git('-c','user.name=Teste','-c','user.email=teste@example.com','-c','commit.gpgSign=false','commit','-m','base');
  const accounts = [
    { id: 'principal', provider: 'claude', state: 'ready', email: 'p@example.com' },
    { id: 'outro', provider: 'claude', state: 'limit', email: 'o@example.com' },
    { id: 'codex', provider: 'codex', state: 'ready', models:modelInfo },
  ];
  const meters = { view: () => accounts, profileDir: () => home, refresh: async () => accounts };
  const ledger = new Ledger(home);
  t.after(() => { ledger.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const opts = { home, meters, ledger, run, refresh: meters.refresh };
  const q = new Queue(opts);
  const step = { title:'Teste', prompt:'Verifique mudanças.', prefer:'codex', mode:'write' };
  const draft = { action:'draft', title:'Lote', project, profile:'principal', steps:[step], ergo:true };
  function approve(steps = [step]) {
    const { id, revision } = q.action({ ...draft, steps });
    q.action({ action:'approve', id, revision, profile:'principal', ergo:q.data.batches[0].ergo, preferences: steps.map(s => s.prefer) });
    return q.data.batches[0];
  }
  return { home, project, accounts, ledger, opts, q, step, draft, approve };
}

integration('vincula o GPT aprovado e pausa se o login mudar ou desaparecer', async t => {
  const { accounts, q, draft, opts } = setup(t, async () => assert.fail('Não deve executar'));
  const codexProfile = 'codex:trabalho';
  const extra = { ...accounts[2], id:codexProfile, email:'pessoa@example.org' };
  assert.throws(() => q.draft({...draft, codexProfile}), /conta GPT/);
  accounts.push(extra);
  const ref = q.draft(draft);
  const revision = q.action({...draft, ...ref, action:'revise', codexProfile});
  const batch = q.data.batches[0];
  const approval = {action:'approve', ...revision, id:ref.id, preferences:['codex'], profile:'principal', ergo:batch.ergo};
  assert.throws(() => q.action(approval), /conta GPT mudou/);
  extra.email = 'diferente@example.org';
  assert.throws(() => q.action({...approval, codexProfile}), /conta GPT mudou/);
  extra.email = 'pessoa@example.org';
  q.action({...approval, codexProfile});
  assert.equal(batch.codexIdentity, extra.email);
  assert.equal(new Queue(opts).view().batches[0].codexProfile, codexProfile);
  extra.email = 'outra@example.org';
  await q.tick();
  assert.equal(batch.status, 'paused');
  assert.match(batch.reason, /mudou/);
  accounts.pop();
  batch.status = 'queued';
  await q.tick();
  assert.equal(batch.status, 'paused');
  assert.match(batch.reason, /ausente/);
});

integration('a cota e o catálogo do GPT escolhido determinam o despacho e a reserva paga', t => {
  const { accounts, draft } = setup(t);
  const extra = { ...accounts[2], id:'codex:outra', state:'limit' };
  accounts.push(extra);
  const batch = {...draft, version:3, codexProfile:extra.id};
  const step = { category:'triage', mode:'read', model:'gpt-6-luna', effort:'high', prefer:'codex' };
  assert.equal(route(accounts, batch, step, true).agent, undefined);
  accounts[0].state = 'limit';
  assert.equal(route(accounts, batch, step, true).agent, 'ergo');
  assert.equal(route(accounts, {...batch, codexProfile:undefined}, step, true).agent, 'codex');
  extra.state = 'ready';
  extra.models = [];
  assert.match(route(accounts, batch, step, true).reason, /Catálogo/);
  extra.models = modelInfo;
  assert.equal(route(accounts, batch, step, true).agent, 'codex');
  accounts.pop();
  assert.equal(route(accounts, batch, step, true).agent, undefined);
});

integration('only explicit limits on both selected subscriptions can unlock Bedrock', t => {
  const { accounts, draft } = setup(t);
  const step = { category:'triage', mode:'read', model:'gpt-6-luna', effort:'high', prefer:'codex' };
  draft.version = 3;
  for (const c of ['unknown','limit','ready']) for (const x of ['unknown','limit','ready']) {
    accounts[0].state = c;
    accounts[2].state = x;
    const agent = route(accounts, draft, step, true).agent;
    assert.equal(agent, x === 'ready' ? 'codex' : c === 'limit' && x === 'limit' ? 'ergo' : undefined);
  }
  accounts[2].state = 'limit';
  const b = { ...draft, profile:'outro' };
  assert.equal(route(accounts, b, step, true).agent, 'ergo');
  assert.equal(route(accounts, b, step, false).agent, undefined);
  assert.equal(route(accounts, { ...b, ergo:false }, step, true).agent, undefined);
  assert.equal(route(accounts, { ...b, profile:'missing' }, step, true).agent, undefined);
});

integration('draft, approval, pause, serialization and isolated multi-step checkout', async t => {
  const calls = [];
  const { q, project, step, draft } = setup(t, async ({ batch, agent }) => {
    calls.push(agent);
    const file = path.join(batch.dir, 'a');
    if (agent === 'codex') fs.writeFileSync(file, 'edição');
    else assert.equal(fs.readFileSync(file, 'utf8'), 'edição');
    return { ok:true, message:proof, confirmedModel: agent === 'claude' ? 'claude-opus-5-5' : undefined };
  });
  const { id, revision } = q.action({ ...draft, steps:[step, { ...step, prefer:'claude', mode:'read' }] });
  await q.tick();
  assert.equal(q.view().batches[0].status, 'draft');
  q.action({ action:'approve', id, revision, profile:'principal', preferences:['codex','claude'], ergo:false });
  assert.throws(() => q.action({ action:'approve', id }));
  q.action({ action:'pause' });
  await q.tick();
  assert.deepEqual(calls, []);
  q.action({ action:'resume' });
  await Promise.all([q.tick(),q.tick(),q.tick()]);
  assert.deepEqual(calls, ['codex']);
  await q.tick();
  assert.deepEqual(calls, ['codex','claude']);
  assert.equal(q.view().batches[0].status, 'done');
  assert.equal(fs.readFileSync(path.join(project,'a'),'utf8'), 'original');
  const dir = q.data.batches[0].dir;
  assert.equal(execFileSync('git',['remote'],{cwd:dir}).length, 0);
  assert.equal(fs.statSync(path.join(dir,'a')).nlink,1);
});

integration('one retry on a confirmed mid-task limit, never for partial edits', async t => {
  const calls = [];
  const { q, approve } = setup(t, async ({agent, batch}) => {
    calls.push(agent);
    if (calls.length === 3) fs.writeFileSync(path.join(batch.dir,'untracked'),'pending');
    return {ok:false, limit:true, error:'limite'};
  });
  const b = approve();
  // Retain v2 recovery for approved batches saved by an earlier release.
  delete b.version;
  await q.tick(); await q.tick(); await q.tick();
  assert.deepEqual(calls,['codex','claude']);
  assert.equal(b.status,'paused');
  const b2 = approve();
  await q.tick(); await q.tick();
  assert.equal(b2.status,'paused');
  assert.equal(b2.steps[0].attempts,1);
});

integration('a crash or a changed login needs review, no silent replay', async t => {
  const { opts, q, approve, accounts } = setup(t);
  const b = approve();
  b.status = 'running'; b.steps[0].status = 'running'; q.save();
  const restored = new Queue(opts);
  await restored.tick();
  assert.equal(restored.view().batches[0].status,'paused');
  accounts[0].email = 'new@example.com';
  restored.action({action:'retry',id:b.id});
  await restored.tick();
  assert.equal(restored.view().batches[0].status,'paused');
  assert.equal(restored.view().batches[0].steps[0].attempts,0);
});

integration('queue rechecks available balance, fail closed on insufficient funds', async t => {
  const { q, approve, ledger, accounts, step } = setup(t);
  const b = approve([{...step,mode:'read',category:'triage'}]);
  accounts[0].state = accounts[2].state = 'limit';
  ledger.setLimits(50,1.34);
  await q.tick();
  assert.equal(b.status,'waiting');
  assert.equal(b.steps[0].attempts,0);
  ledger.setLimits(50,10);
  await q.tick();
  assert.equal(b.steps[0].agent,'ergo');
  assert.equal(b.status,'done');
});

integration('server filters credentials and requires local approval, task cannot enable itself', async t => {
  const { start } = await import('../src/fila/server.mjs');
  const { opts, draft } = setup(t);
  const server = await start({ ...opts, auto:false, notify:()=>{} });
  t.after(() => server.close());
  const {port, token} = server.config;
  const origin = 'http://127.0.0.1:' + port;
  const headers = { 'content-type':'application/json', 'X-Rodizio-Token':token };
  const post = (payload,h) => fetch(origin+'/api/action',{method:'POST',headers:{...headers,...h},body:JSON.stringify(payload)});
  assert.equal((await fetch(origin+'/api/state')).status,401);
  assert.equal((await post(draft,{origin:'https://example.com'})).status,403);
  const {id,revision} = await (await post(draft)).json();
  assert.ok(id);
  const approval = {action:'approve', id, revision, profile:'principal', preferences:['codex'], ergo:false};
  assert.equal((await post(approval)).status,403);
  assert.equal((await post(approval,{origin})).status,200);
  assert.equal(server.queue.view().batches[0].status,'queued');
  assert.equal((await post({action:'login',profile:'../bad'},{origin})).status,400);
  assert.equal((await post({action:'login',provider:'codex',profile:'novo'})).status,403);
  assert.equal((await post({action:'login',provider:'outro',profile:'novo'},{origin})).status,400);
  assert.equal((await post({action:'settings',limit:-1,batchLimit:10,enabled:true},{origin})).status,400);
  assert.equal((await post({action:'settings',limit:25,batchLimit:5,enabled:true},{origin})).status,200);
  assert.equal(server.queue.view().ergo.limit,25);
  assert.equal((await fetch(origin+'/api/accounts/adopt',{method:'POST',headers})).status,404);
});

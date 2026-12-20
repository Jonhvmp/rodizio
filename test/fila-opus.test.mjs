import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { OPUS, presets } from '../src/fila/plan.mjs';
import { configureAutonomy } from '../src/fila/autonomy.mjs';
import { bindOpus } from '../src/fila/schedule.mjs';

const [major, minor] = process.versions.node.split('.').map(Number);
const integration = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13) ? test : test.skip;
// A light step can share the machine with another one, the condition for two Opus steps at once.
const decide = {title:'Decidir', prompt:'Escolha a opção e cite a linha.', mode:'read', category:'strategy', load:'light',
  criteria:['Cita a linha.']};
const list = {title:'Listar', prompt:'Leia a lista e indique a origem.', mode:'read', category:'routine', load:'light',
  criteria:['Cita a linha correta.']};
// A report in the format the queue accepts, as in test/fila-plan.test.mjs.
const proof = {summary:'Encontrado', checks:[{ok:true, evidence:'cores.txt linha 2'}], pending:[], files:['cores.txt'], decisions:[], tests:[]};
const ok = (d = {}) => ({ok:true, message:JSON.stringify({...proof, ...d}), usage:{input:20, output:8}});

async function until(check, what) {
  for (let i = 0; i < 1600; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Tempo esgotado: ' + what);
}

// Disposable service with simulated meters: two Claude accounts of the same person and one Codex. No real agents.
// With answer, each step ends with its result; without it, the step stays running until the queue stops.
async function fixture(t, answer) {
  const { start } = await import('../src/fila/server.mjs');
  const root = mkdtempSync(join(tmpdir(), 'rodizio-opus-'));
  const home = join(root, '.rodizio-fila');
  mkdirSync(home, {mode:0o700});
  let service;
  // One hook keeps the order: the service stops its steps before the folder goes away.
  t.after(async () => {
    await service?.close();
    rmSync(root, {recursive:true, force:true});
  });
  const project = name => {
    const dir = join(root, name);
    mkdirSync(dir);
    const git = (...args) => execFileSync('git', ['-C',dir,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args]);
    git('init','-q');
    writeFileSync(join(dir, 'cores.txt'), 'areia\nazul\n');
    git('add', 'cores.txt');
    git('-c','user.name=Teste','-c','user.email=teste@example.org','commit','-qm','base');
    return dir;
  };
  const accounts = [
    {id:'principal', provider:'claude', state:'ready', email:'eu@example.com'},
    {id:'trabalho', provider:'claude', state:'ready', email:'eu@trabalho.example'},
    {id:'codex', provider:'codex', state:'ready', email:'codex@example.com',
      models:Object.values(presets).map(p => ({model:p.model, efforts:[p.effort]}))},
    {id:'extra', provider:'claude', state:'ready', email:'extra@example.org'},
    {id:'reserva', provider:'claude', state:'ready', email:'reserva@example.org'},
  ];
  const calls = [];
  // Without answer, the executor waits until the test stops the queue, so each step stays on its account while the test reads it.
  const run = ({batch, step, agent, signal}) => new Promise(resolve => {
    calls.push({id:batch.id, agent, profile:agent === 'claude' ? batch.profile : batch.codexProfile ?? 'codex', model:step.model});
    if (answer) return resolve(answer({batch, step, agent}));
    const stop = () => resolve({ok:false, error:'Interrompido pelo teste.'});
    // The queue may stop before the copy is ready, so the signal can arrive already aborted.
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, {once:true});
  });
  service = await start({home, run, auto:false, notify:()=>{},
    meters:{view:()=>accounts, profileDir:()=>home, refresh:async()=>accounts}});
  const q = service.queue;
  const main = project('repo'), other = project('outro');
  configureAutonomy(home, ['ativar', main, other], q.view());
  function approve(dir = main, steps = [decide], extra = {}) {
    const {id, revision} = q.draft({title:'Lote', project:dir, steps, ...extra});
    const b = q.data.batches.find(x => x.id === id);
    q.action({action:'approve', id, revision, profile:b.profile, preferences:b.steps.map(s => s.prefer), ergo:false});
    return b;
  }
  // One pass of the scheduler. tick() resolves only when its steps end, so the test waits for the pass alone.
  const errors = [];
  async function pass() {
    q.tick().catch(error => errors.push(error));
    await until(() => !q.busy, 'fim da rodada da fila');
    assert.deepEqual(errors, []);
  }
  const active = () => q.resources().active.map(a => [a.id, a.profile]);
  const cli = async (...args) => (await promisify(execFile)(process.execPath, ['bin/rodizio-fila', ...args],
    {env:{HOME:root, PATH:process.env.PATH}, timeout:10000})).stdout;
  // What the terminal printed: stdout on success, stderr on failure, so a wrong answer fails as an assertion.
  const said = (...args) => cli(...args).then(out => out, error => error.stderr || error.message);
  return {q, accounts, calls, approve, project, other, pass, active, cli, said};
}

integration('etapa do Opus vai para a conta Claude de apoio quando a principal passa do limite', {timeout:20000}, async t => {
  const {q, accounts, calls, approve, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  const b = approve();
  await pass();
  assert.deepEqual(active(), [[b.id, 'trabalho']]);
  await until(() => calls.length === 1, 'executor chamado');
  assert.deepEqual(calls.map(c => [c.agent, c.profile, c.model]), [['claude', 'trabalho', OPUS]]);
  assert.equal(b.profile, 'principal');
  assert.equal(b.steps[0].log.at(-1).profile, 'trabalho');
});

integration('conta Claude de apoio só se liga pelo comando local, com dois logins Claude diferentes', {timeout:20000}, async t => {
  const {q, accounts} = await fixture(t);
  const bind = (secondary, local = true) => () => q.action({action:'opus', secondary}, local);
  assert.throws(bind('trabalho', false), /local/);
  for (const id of ['principal', 'codex', 'ausente']) assert.throws(bind(id), /diferentes/);
  accounts[1].email = ' EU@example.com ';
  assert.throws(bind('trabalho'), /diferentes/);
  accounts[1].email = 'eu@trabalho.example';
  bind('trabalho')();
  assert.deepEqual(q.resources().opus, ['trabalho']);
});

integration('leitura vencida na principal também leva a etapa do Opus para a conta de apoio', {timeout:20000}, async t => {
  const {q, accounts, approve, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  Object.assign(accounts[0], {state:'unknown', reason:'Leitura vencida'});
  const b = approve();
  await pass();
  assert.deepEqual(active(), [[b.id, 'trabalho']]);
});

integration('revisão final de lote crítico roda na conta de apoio com a principal acima do limite', {timeout:20000}, async t => {
  const {q, accounts, calls, approve} = await fixture(t, ({step}) =>
    step.category === 'review' ? {...ok({verdict:'approve'}), confirmedModel:OPUS} : ok());
  q.action({action:'opus', secondary:'trabalho'}, true);
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  const b = approve(undefined, [list], {critical:true});
  await q.tick();
  assert.equal(b.status, 'review');
  await q.tick();
  assert.equal(b.status, 'done');
  assert.deepEqual(calls.map(c => [c.agent, c.profile]), [['codex', 'codex'], ['claude', 'trabalho']]);
  assert.equal(b.steps.at(-1).log.at(-1).profile, 'trabalho');
});

integration('login trocado ou conta de apoio desligada faz a etapa do Opus esperar a principal de novo', {timeout:20000}, async t => {
  const {q, accounts, approve, pass, active} = await fixture(t);
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  const b = approve();
  q.action({action:'opus', secondary:'trabalho'}, true);
  q.action({action:'opus', secondary:null}, true);
  await pass();
  assert.deepEqual(active(), []);
  assert.equal(b.reason, 'Aguardando Opus 5.5 · principal · Semana 72%');
  q.action({action:'opus', secondary:'trabalho'}, true);
  accounts[1].email = 'novo@trabalho.example';
  // A new principal reading shows that the reason below comes from this pass, not from the one above.
  accounts[0].reason = 'Semana 74%';
  await pass();
  assert.deepEqual(active(), []);
  assert.equal(b.reason, 'Aguardando Opus 5.5 · principal · Semana 74%. Conta de apoio trabalho parada. ' +
    'O login de uma das contas mudou ou saiu desde o vínculo.');
  accounts[1].email = 'eu@trabalho.example';
  await pass();
  assert.deepEqual(active(), [[b.id, 'trabalho']]);
});

integration('limite durante a etapa segura a etapa nas duas contas, e a espera avisa a conta de apoio parada', {timeout:20000}, async t => {
  const {q, accounts, approve, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  const b = approve();
  // The step hit a limit a moment ago: both accounts read as ready, and the step waits for a new reading.
  b.steps[0].cooldown = Date.now() + 60_000;
  await pass();
  assert.deepEqual(active(), []);
  assert.equal(b.reason, 'Limite durante a etapa. Aguardando nova leitura da cota.');
  accounts[1].email = 'novo@trabalho.example';
  await pass();
  assert.deepEqual(active(), []);
  assert.equal(b.reason, 'Limite durante a etapa. Aguardando nova leitura da cota. Conta de apoio trabalho parada. ' +
    'O login de uma das contas mudou ou saiu desde o vínculo.');
});

integration('com as duas contas acima do limite, a etapa do Opus espera até uma delas voltar', {timeout:20000}, async t => {
  const {q, accounts, approve, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  Object.assign(accounts[1], {state:'limit', reason:'Semana 75%'});
  const b = approve();
  await pass();
  assert.deepEqual(active(), []);
  assert.equal(b.reason, 'Aguardando Opus 5.5 · principal · Semana 72%');
  Object.assign(accounts[1], {state:'ready', reason:'Disponível'});
  await pass();
  assert.deepEqual(active(), [[b.id, 'trabalho']]);
});

integration('com a principal ocupada e a conta de apoio parada, a espera avisa as duas coisas', {timeout:20000}, async t => {
  const {q, accounts, approve, other, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  q.action({action:'parallel', mode:'automatico'});
  const first = approve();
  await pass();
  assert.deepEqual(active(), [[first.id, 'principal']]);
  accounts[1].email = 'novo@trabalho.example';
  const second = approve(other);
  await pass();
  assert.deepEqual(active(), [[first.id, 'principal']]);
  assert.equal(q.view().batches.find(b => b.id === second.id).waitReason, 'Conta autorizada em uso por outra etapa. ' +
    'Conta de apoio trabalho parada. O login de uma das contas mudou ou saiu desde o vínculo.');
});

integration('lote fora da autonomia continua esperando a principal, e o de dentro usa a conta de apoio', {timeout:20000}, async t => {
  const {q, accounts, approve, project, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  const outside = approve(project('fora'));
  const inside = approve();
  await pass();
  assert.deepEqual(active(), [[inside.id, 'trabalho']]);
  assert.equal(outside.status, 'waiting');
  assert.match(outside.reason, /Opus 5\.5 · principal/);
  // A stopped support account is news only for the batches that could use it. The serial queue skips the
  // pass while its one slot is taken, so the automatic mode opens a second slot for the waiting batch.
  q.action({action:'parallel', mode:'automatico'});
  accounts[1].email = 'novo@trabalho.example';
  accounts[0].reason = 'Semana 74%';
  await pass();
  assert.equal(outside.reason, 'Aguardando Opus 5.5 · principal · Semana 74%');
});

integration('no modo automático, duas etapas do Opus rodam juntas, uma em cada conta Claude', {timeout:20000}, async t => {
  const {q, calls, approve, other, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  q.action({action:'parallel', mode:'automatico'});
  const first = approve();
  const second = approve(other);
  await pass();
  assert.deepEqual(active(), [[first.id, 'principal'], [second.id, 'trabalho']]);
  await until(() => calls.length === 2, 'executor chamado duas vezes');
  assert.deepEqual(calls.map(c => [c.id, c.profile]).sort(), [[first.id, 'principal'], [second.id, 'trabalho']].sort());
});

integration('com a principal livre, o Opus fica nela mesmo com outra etapa rodando no Codex', {timeout:20000}, async t => {
  const {q, approve, other, pass, active} = await fixture(t);
  q.action({action:'opus', secondary:'trabalho'}, true);
  q.action({action:'parallel', mode:'automatico'});
  const list = {title:'Listar', prompt:'Liste os arquivos da raiz.', mode:'read', category:'routine', load:'light', criteria:['Lista os arquivos.']};
  const codex = approve(other, [list]);
  const opus = approve();
  await pass();
  assert.deepEqual(active(), [[codex.id, 'codex'], [opus.id, 'principal']]);
});

integration('terminal e recursos mostram a conta de apoio parada quando o login dela muda', {timeout:30000}, async t => {
  const {accounts, cli, said} = await fixture(t);
  const stopped = 'O login de uma das contas mudou ou saiu desde o vínculo.';
  await cli('fila', 'opus', 'trabalho');
  accounts[1].email = 'novo@trabalho.example';
  assert.equal(await said('fila', 'opus'), 'Opus 5.5 ligado à conta trabalho, mas parado. ' + stopped + ' Volte o login. ' +
    'Se a troca foi de propósito, ligue a conta de novo. Se foi na principal, rode também rodizio autonomia ativar com as raízes ' +
    'que rodizio autonomia mostra. Esse ativar volta as correções ao padrão.\n');
  assert.deepEqual(JSON.parse(await cli('recursos', '--json')).opusBlocked, {trabalho:stopped});
  assert.equal(await said('fila', 'opus', '--json'), JSON.stringify({opus:['trabalho'], blocked:{trabalho:stopped}}) + '\n');
  accounts[1].email = 'eu@trabalho.example';
  assert.equal(await said('fila', 'opus', '--json'), JSON.stringify({opus:['trabalho'], blocked:null}) + '\n');
  assert.equal(JSON.parse(await cli('recursos', '--json')).opusBlocked, undefined);
  assert.match(await said('fila', 'opus'), /^Opus 5\.5 também na conta trabalho/);
});

integration('rodizio fila opus liga, mostra e desliga a conta de apoio pelo terminal', {timeout:30000}, async t => {
  const {cli, said} = await fixture(t);
  assert.match(await cli('--help'), /fila .*opus \[CONTA\.\.\.\|desligar\]/);
  assert.match(await cli('fila', 'opus'), /Opus 5\.5 só na conta Claude de cada lote/);
  assert.match(await cli('fila', 'opus', 'trabalho'), /Opus 5\.5 também na conta trabalho/);
  assert.deepEqual(JSON.parse(await cli('recursos', '--json')).opus, ['trabalho']);
  await assert.rejects(cli('fila', 'opus', 'codex'), /diferentes/);
  assert.match(await said('fila', 'opus', 'trabalho', 'desligar'),
    /^Rodízio · Use rodizio fila opus \[CONTA\.\.\.\|desligar\] \[--json\]/);
  assert.match(await cli('fila', 'opus', 'desligar'), /Opus 5\.5 só na conta Claude de cada lote/);
  assert.equal(JSON.parse(await cli('recursos', '--json')).opus, undefined);
  assert.equal(await said('fila', 'opus', '--json'), '{"opus":null,"blocked":null}\n');
});

integration('com várias contas de apoio e a principal acima do limite, duas etapas do Opus rodam juntas, na ordem das contas', {timeout:20000}, async t => {
  const {q, accounts, calls, approve, other, pass, active, said} = await fixture(t);
  assert.equal(await said('fila', 'opus', 'trabalho', 'reserva'), 'Opus 5.5 também nas contas trabalho e reserva, ' +
    'nessa ordem, quando a principal não está disponível ou já roda outra etapa, nos lotes da autonomia.\n');
  q.action({action:'parallel', mode:'automatico'});
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  const first = approve();
  const second = approve(other);
  await pass();
  assert.deepEqual(active(), [[first.id, 'trabalho'], [second.id, 'reserva']]);
  await until(() => calls.length === 2, 'executor chamado duas vezes');
  assert.deepEqual(calls.map(c => [c.id, c.profile]).sort(), [[first.id, 'trabalho'], [second.id, 'reserva']].sort());
});

for (const [state, reason] of [['limit', 'Semana 75%'], ['unknown', 'Leitura vencida']]) {
  integration('conta de apoio com estado ' + state + ' fica de fora, e a próxima da lista pega a etapa do Opus', {timeout:20000}, async t => {
    const {q, accounts, approve, pass, active, said} = await fixture(t);
    assert.match(await said('fila', 'opus', 'trabalho', 'reserva'), /^Opus 5\.5 também nas contas trabalho e reserva/);
    Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
    Object.assign(accounts[1], {state, reason});
    const b = approve();
    await pass();
    assert.deepEqual(active(), [[b.id, 'reserva']]);
  });
}

integration('contas de apoio repetidas, a principal ou o mesmo login duas vezes são recusados, e a lista fica como estava', {timeout:20000}, async t => {
  const {q, accounts, said} = await fixture(t);
  const bind = secondary => () => q.action({action:'opus', secondary}, true);
  assert.equal(await said('fila', 'opus', 'trabalho', 'reserva', 'extra'), 'Opus 5.5 também nas contas trabalho, ' +
    'reserva e extra, nessa ordem, quando a principal não está disponível ou já roda outra etapa, nos lotes da autonomia.\n');
  assert.equal(q.data.events[0].message, 'Opus 5.5 também nas contas trabalho, reserva e extra, nessa ordem, ' +
    'quando a principal não está disponível ou já roda outra etapa.');
  assert.doesNotThrow(bind(['trabalho', 'reserva']));
  for (const ids of [['trabalho', 'trabalho'], ['trabalho', 'principal'], ['trabalho', 'codex'], ['trabalho', 'ausente'], []])
    assert.throws(bind(ids), /diferentes/);
  accounts.find(a => a.id === 'extra').email = ' EU@trabalho.example';
  assert.throws(bind(['trabalho', 'extra']), /diferentes/);
  assert.deepEqual(q.resources().opus, ['trabalho', 'reserva']);
});

integration('login trocado numa conta de apoio para só ela, e a espera e o terminal dizem qual parou', {timeout:20000}, async t => {
  const {q, accounts, approve, other, pass, active, said} = await fixture(t);
  const stopped = 'O login de uma das contas mudou ou saiu desde o vínculo.';
  assert.match(await said('fila', 'opus', 'trabalho', 'reserva'), /^Opus 5\.5 também nas contas trabalho e reserva/);
  q.action({action:'parallel', mode:'automatico'});
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  accounts.find(a => a.id === 'reserva').email = 'novo@example.org';
  const first = approve();
  const second = approve(other);
  await pass();
  assert.deepEqual(active(), [[first.id, 'trabalho']]);
  assert.equal(q.view().batches.find(b => b.id === second.id).waitReason,
    'Conta autorizada em uso por outra etapa. Conta de apoio reserva parada. ' + stopped);
  assert.equal(await said('fila', 'opus', '--json'), JSON.stringify({opus:['trabalho', 'reserva'], blocked:{reserva:stopped}}) + '\n');
  assert.equal(await said('fila', 'opus'), 'Opus 5.5 também na conta trabalho quando a principal não está disponível ou já roda ' +
    'outra etapa, nos lotes da autonomia. Conta de apoio reserva parada. ' + stopped +
    ' Volte o login. Se a troca foi de propósito, ligue as contas de novo.\n');
  accounts[1].email = 'novo@trabalho.example';
  await pass();
  assert.equal(second.reason, 'Aguardando Opus 5.5 · principal · Semana 72%. Contas de apoio trabalho e reserva paradas. ' + stopped);
  assert.equal(await said('fila', 'opus'), 'Opus 5.5 ligado às contas trabalho e reserva, mas parado. ' + stopped +
    ' Volte o login. Se a troca foi de propósito, ligue as contas de novo. Se foi na principal, rode também rodizio autonomia ativar ' +
    'com as raízes que rodizio autonomia mostra. Esse ativar volta as correções ao padrão.\n');
});

integration('login trocado na principal para todas as contas de apoio, até elas serem ligadas de novo', {timeout:20000}, async t => {
  const {q, accounts, approve, pass, active} = await fixture(t);
  const stopped = 'O login de uma das contas mudou ou saiu desde o vínculo.';
  q.action({action:'opus', secondary:['trabalho', 'reserva']}, true);
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%', email:'novo@example.com'});
  assert.deepEqual(q.resources().opusBlocked, {trabalho:stopped, reserva:stopped});
  // The autonomy takes the new principal login only when activated again, and the support accounts still wait for a new binding.
  const b = approve();
  configureAutonomy(q.home, ['ativar', b.project], q.view());
  await pass();
  assert.deepEqual(active(), []);
  assert.equal(b.reason, 'Aguardando Opus 5.5 · principal · Semana 72%. Contas de apoio trabalho e reserva paradas. ' + stopped);
  q.action({action:'opus', secondary:['trabalho', 'reserva']}, true);
  await pass();
  assert.deepEqual(active(), [[b.id, 'trabalho']]);
});

integration('vínculo de uma conta gravado como objeto, e não como lista, continua valendo', {timeout:20000}, async t => {
  const {q, accounts, approve, pass, active, said} = await fixture(t);
  // One binding stored as an object, the shape bindOpus returns, instead of a list.
  q.data.opusPool = bindOpus(accounts, 'trabalho');
  Object.assign(accounts[0], {state:'limit', reason:'Semana 72%'});
  const b = approve();
  await pass();
  assert.deepEqual(active(), [[b.id, 'trabalho']]);
  assert.equal(await said('fila', 'opus', '--json'), JSON.stringify({opus:['trabalho'], blocked:null}) + '\n');
});

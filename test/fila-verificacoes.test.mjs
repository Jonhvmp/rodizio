import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OPUS, plan, presets } from '../src/fila/plan.mjs';
import { instructions } from '../src/fila/quality.mjs';
import { testBox, passedCount } from '../src/fila/validation.mjs';

const [major,minor] = process.versions.node.split('.').map(Number);
const linux = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13);
const integration = linux ? test : test.skip;
const { Queue } = linux ? await import('../src/fila/queue.mjs') : {};
const { createWorker, execute } = linux ? await import('../src/fila/workers.mjs') : {};
const { runChecks } = linux ? await import('../src/fila/checks.mjs') : {};
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const check = {name:'unidade',runner:'node',cwd:'.',files:['soma.test.mjs']};
const edit = {title:'Corrigir soma',prompt:'Corrija a soma.',mode:'write',category:'routine',
  criteria:['A soma retorna 4.'],checks:[check]};
const report = (d={}) => JSON.stringify({summary:'Feito',checks:[{ok:true,evidence:'soma.mjs linha 1'}],
  pending:[],files:['soma.mjs'],decisions:[],tests:['node --test soma.test.mjs passou.'],...d});
const ok = (d={},session='sessao-1') => ({ok:true,message:report(d),usage:{input:20,output:8},session});
const passing = {ok:true,tests:['unidade: node --test soma.test.mjs retornou 0. Casos aprovados, 1.'],failed:[]};
const failing = tail => ({ok:false,tests:[],failed:[{name:'unidade',code:1,tail}]});
const ready = () => [
  {id:'principal',provider:'claude',state:'ready',email:'claude@example.com'},
  {id:'codex',provider:'codex',state:'ready',email:'codex@example.com',
    models:Object.values(presets).map(p=>({model:p.model,efforts:[p.effort]}))},
];

function repo(dir) {
  fs.mkdirSync(dir,{recursive:true});
  const git = (...args) => execFileSync('git',['-C',dir,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args]);
  git('init','-q');
  fs.writeFileSync(path.join(dir,'soma.mjs'),'export const soma = (a,b) => a - b;\n');
  fs.writeFileSync(path.join(dir,'soma.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {soma} from './soma.mjs';\n"+
    "test('soma',()=>assert.equal(soma(2,2),4));\n");
  git('add','.');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','base');
  return git;
}

function setup(t, run, checkRunner) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-checks-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'original');
  repo(project);
  const accounts = ready();
  const meters = {view:()=>accounts,profileDir:()=>home};
  const opts = {home,run,checkRunner,meters,refresh:async()=>{},ledger:{summary:()=>({available:50,batchAvailable:10})}};
  const q = new Queue(opts);
  function approve(input={}) {
    const {id,revision} = q.draft({project,title:'Lote',steps:[edit],...input});
    const b = q.data.batches[0];
    q.action({action:'approve',id,revision,preferences:b.steps.map(s=>s.prefer),profile:b.profile,ergo:b.ergo});
    return b;
  }
  return {q,opts,project,approve,home};
}

test('o plano aceita verificações declaradas e itens manuais só em edição pelo Codex', () => {
  const step = plan({steps:[{...edit,manual:['Abrir no macOS.'],
    checks:[{...check,services:['postgres'],env:{DATABASE_URL:'postgresql+asyncpg://rodizio_test@/rodizio_test?host=/db'}}]}]}).steps[0];
  assert.deepEqual(step.checks,[{name:'unidade',runner:'node',cwd:'.',files:['soma.test.mjs'],pythonPath:[],
    services:['postgres'],env:{DATABASE_URL:'postgresql+asyncpg://rodizio_test@/rodizio_test?host=/db'}}]);
  assert.deepEqual(step.manual,['Abrir no macOS.']);
  assert.equal(plan({steps:[{...edit,checks:undefined}]}).steps[0].checks,undefined);
  const bad = c => () => plan({steps:[{...edit,checks:[{...check,...c}]}]});
  assert.throws(bad({runner:'cargo'}),/verificação declarada/);
  assert.throws(bad({cwd:'/etc'}),/verificação declarada/);
  assert.throws(bad({files:Array.from({length:13},(_,i)=>'t'+i+'.test.mjs')}),/verificação declarada/);
  assert.throws(bad({files:['../fora.test.mjs']}),/verificação declarada/);
  assert.throws(bad({services:['redis']}),/verificação declarada/);
  assert.throws(bad({env:{minusculo:'x'}}),/verificação declarada/);
  assert.throws(bad({dependencies:'relativo'}),/verificação declarada/);
  assert.throws(()=>plan({steps:[{...edit,mode:'read'}]}),/Verificações declaradas exigem edição pelo Codex/);
  assert.throws(()=>plan({steps:[{...edit,category:'strategy',model:undefined}]}),/Verificações declaradas exigem edição pelo Codex/);
  assert.throws(()=>plan({steps:[{...edit,manual:Array.from({length:11},()=>'x')}]}),/itens manuais/);
});

test('o executor conhece as verificações do Rodízio e não as trata como pendência externa', () => {
  const steps = plan({critical:true,steps:[{...edit,manual:['Abrir no macOS.']}]}).steps;
  const batch = {title:'Lote',context:'',steps};
  const {prompt} = instructions(batch,steps[0]);
  assert.match(prompt,/Verificações declaradas/);
  assert.match(prompt,/unidade: node em \., soma\.test\.mjs/);
  assert.match(prompt,/Não as coloque em pending/);
  assert.match(prompt,/Abrir no macOS\./);
  assert.doesNotMatch(prompt,/blocker "external" e os comandos em pending/);
  steps[0].status = 'done';
  const review = instructions(batch,steps[1]).prompt;
  assert.match(review,/Abrir no macOS\./);
  assert.match(review,/verificação manual/);
});

// Thermal protection stops the running attempt; recovery happens over later samples.
async function protectionFixture(t, interruptions) {
  const { configureAutonomy } = await import('../src/fila/autonomy.mjs');
  const { Governor } = await import('../src/fila/resources.mjs');
  let calls = 0;
  const fixture = setup(t, async ({batch,signal}) => {
    calls++;
    if (calls <= interruptions) {
      fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a +' + calls);
      return new Promise(resolve => signal.addEventListener('abort',()=>resolve(ok()),{once:true}));
    }
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b;\n');
    return ok();
  }, async () => passing);
  const {q,approve,project,home} = fixture;
  configureAutonomy(home,['ativar',project],q.view());
  let now = 0;
  const m = {available:17,swapFree:12,diskFree:30,temperature:65,memoryPressure:0,ioPressure:0,busy:1,idle:1};
  q.governor = new Governor(home,{sample:()=>m,clock:()=>now});
  for (; now <= 60000; now += 5000) q.sample();
  const b = approve({steps:[{...edit,load:'light'}]});
  const settle = () => new Promise(resolve => setTimeout(resolve,30));
  async function interrupt() {
    const running = q.tick();
    await settle();
    m.temperature = 96;
    for (let i = 0; i < 3; i++) { now += 5000; q.sample(); }
    await running;
    m.temperature = 61;
    for (let i = 0; i < 25; i++) { now += 5000; q.sample(); }
  }
  async function resume() {
    for (let i = 0; i < 4 && !['done','paused','needs_changes'].includes(b.status); i++) {
      now += 5000; q.sample();
      await q.tick();
    }
  }
  return {b,interrupt,resume,calls:()=>calls};
}

integration('a interrupção pela proteção com a cópia alterada retoma sozinha a etapa com verificações', async t => {
  const {b,interrupt,resume,calls} = await protectionFixture(t,1);
  await interrupt();
  assert.equal(b.status,'waiting');
  await resume();
  assert.equal(b.status,'done',b.reason);
  assert.equal(calls(),2);
  assert.equal(fs.readFileSync(path.join(b.dir,'soma.mjs'),'utf8'),'export const soma = (a,b) => a + b;\n');
  assert.equal(b.steps[0].log[1].adoptedAfterProtection,true);
  assert.equal(b.steps[0].log[1].validation.by,'rodizio');
});

integration('o reinício do serviço no meio de uma etapa com verificações retoma sozinho quando o serviço volta', async t => {
  const { configureAutonomy } = await import('../src/fila/autonomy.mjs');
  let calls = 0;
  const {q,opts,approve,project,home} = setup(t, async ({batch,signal}) => {
    calls++;
    if (calls === 1) {
      fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a +1');
      return new Promise(resolve => signal.addEventListener('abort',()=>resolve(ok()),{once:true}));
    }
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b;\n');
    return ok();
  }, async () => passing);
  configureAutonomy(home,['ativar',project],q.view());
  const {id} = approve({steps:[{...edit,load:'light'}]});
  const running = q.tick();
  await new Promise(resolve => setTimeout(resolve,30));
  await q.shutdown();
  await running;
  const stopped = q.data.batches.find(x => x.id === id);
  assert.equal(stopped.status,'waiting',stopped.reason);
  const again = new Queue(opts);
  const b = () => again.data.batches.find(x => x.id === id);
  for (let i = 0; i < 4 && !['done','paused','needs_changes'].includes(b().status); i++) await again.tick();
  assert.equal(b().status,'done',b().reason);
  assert.equal(calls,2);
  assert.equal(b().steps[0].log[0].verdict,'interrupted');
  assert.equal(b().steps[0].log[1].validation.by,'rodizio');
});

test('o reinício do serviço numa etapa sem verificações continua pedindo conferência', async t => {
  if (!linux) return t.skip();
  let calls = 0;
  const {q,approve} = setup(t, async ({signal}) => {
    calls++;
    return new Promise(resolve => signal.addEventListener('abort',()=>resolve(ok()),{once:true}));
  });
  const {id} = approve({steps:[{...edit,checks:undefined}]});
  const running = q.tick();
  await new Promise(resolve => setTimeout(resolve,30));
  await q.shutdown();
  await running;
  const b = q.data.batches.find(x => x.id === id);
  assert.equal(calls,1);
  assert.equal(b.status,'paused');
  assert.match(b.reason,/Serviço interrompido\. Cópia preservada/);
});

integration('a etapa com verificações aguenta três interrupções seguidas pela proteção sem pedir conferência', async t => {
  const {b,interrupt,resume,calls} = await protectionFixture(t,3);
  for (let i = 0; i < 3; i++) {
    await interrupt();
    assert.equal(b.status,'waiting',b.reason);
  }
  await resume();
  assert.equal(b.status,'done',b.reason);
  assert.equal(calls(),4);
});

integration('verificações declaradas rodam na etapa e aceitam sem validação externa nem conferência', async t => {
  const runs = [], calls = [];
  const {q,approve} = setup(t,async({batch,step,resume})=>{
    runs.push({mode:step.mode,resume});
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b;\n');
    return ok();
  },async({checks})=>{ calls.push(checks.map(c=>c.name)); return passing; });
  const b = approve();
  await q.tick();
  assert.equal(b.status,'done');
  assert.equal(b.steps[0].attempts,1);
  assert.deepEqual(calls,[['unidade']]);
  assert.equal(runs.length,1);
  const attempt = b.steps[0].log[0];
  assert.equal(attempt.verdict,'pass');
  assert.equal(attempt.validation.by,'rodizio');
  assert.equal(attempt.validation.snapshot,b.snapshot);
  assert.match(attempt.validation.tests[0],/Casos aprovados, 1/);
  assert.match(attempt.validation.reportSha256,/^[a-f0-9]{64}$/);
});

integration('a falha das verificações volta à mesma sessão do Codex com a saída e conclui na mesma tentativa', async t => {
  const runs = [];
  let round = 0;
  const {q,approve} = setup(t,async({batch,resume,codexHome})=>{
    runs.push({resume,codexHome});
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b + '+runs.length+';\n');
    return ok({},'sessao-1');
  },async()=> ++round === 1 ? failing('AssertionError: 5 !== 4') : passing);
  const b = approve();
  await q.tick();
  assert.equal(b.status,'done');
  assert.equal(b.steps[0].attempts,1);
  assert.equal(runs.length,2);
  assert.equal(runs[0].resume,undefined);
  assert.equal(runs[1].resume.session,'sessao-1');
  assert.equal(runs[1].resume.round,1);
  assert.match(runs[1].resume.prompt,/AssertionError: 5 !== 4/);
  assert.match(runs[1].resume.prompt,/unidade/);
  assert.ok(runs[0].codexHome && runs[1].codexHome === runs[0].codexHome);
  const attempt = b.steps[0].log[0];
  assert.equal(attempt.rounds.length,2);
  assert.equal(attempt.rounds[0].kind,'checks');
  assert.equal(attempt.usage.input,40);
});

integration('a mesma falha na mesma árvore para a etapa sem nova tentativa', async t => {
  const runs = [];
  const {q,approve} = setup(t,async({batch})=>{
    runs.push(1);
    if (runs.length === 1) fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = () => 5;\n');
    return ok();
  },async()=>failing('AssertionError: 5 !== 4'));
  const b = approve();
  await q.tick();
  assert.equal(runs.length,2);
  assert.equal(b.status,'needs_changes');
  assert.equal(b.steps[0].attempts,1);
  assert.equal(b.steps[0].quality.blocker,'code');
  assert.match(b.steps[0].quality.reason,/sem progresso/);
  assert.match(b.steps[0].quality.pending.join(' '),/unidade/);
});

integration('as correções na mesma sessão têm limite de três por tentativa', async t => {
  const runs = [];
  const {q,approve} = setup(t,async({batch})=>{
    runs.push(1);
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = () => '+runs.length+';\n');
    return ok();
  },async()=>failing('AssertionError: '+runs.length+' !== 4 em '+Math.random()));
  const b = approve();
  await q.tick();
  assert.equal(runs.length,4);
  assert.equal(b.status,'needs_changes');
  assert.match(b.steps[0].quality.reason,/três correções/);
});

integration('relatório com pendência volta à mesma sessão antes dos testes do Rodízio', async t => {
  const runs = [], calls = [];
  const {q,approve} = setup(t,async({batch,resume})=>{
    runs.push(resume);
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b; // '+runs.length+'\n');
    return runs.length === 1 ? ok({pending:['Falta tratar números negativos.']}) : ok();
  },async()=>{ calls.push(1); return passing; });
  const b = approve();
  await q.tick();
  assert.equal(b.status,'done');
  assert.equal(runs.length,2);
  assert.equal(calls.length,1);
  assert.match(runs[1].prompt,/Falta tratar números negativos/);
  assert.equal(b.steps[0].log[0].rounds[0].kind,'report');
});

integration('modelo divergente não é corrigido na sessão nem roda testes', async t => {
  const runs = [], calls = [];
  const {q,approve} = setup(t,async()=>{ runs.push(1); return {...ok(),confirmedModel:'outro-modelo'}; },
    async()=>{ calls.push(1); return passing; });
  const b = approve();
  await q.tick();
  assert.equal(runs.length,1);
  assert.equal(calls.length,0);
  assert.equal(b.status,'needs_changes');
  assert.match(b.steps[0].quality.reason,/modelo/);
});

integration('declarar verificações num lote pausado com a cópia alterada retoma a etapa pela cópia atual', async t => {
  const runs = [];
  const {q,approve} = setup(t,async({batch})=>{
    runs.push(fs.readFileSync(path.join(batch.dir,'soma.mjs'),'utf8'));
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b;\n');
    return runs.length === 1 ? ok({blocker:'external',pending:['Falta rodar soma.test.mjs fora da cópia.']}) : ok();
  },async()=>passing);
  const b = approve({steps:[{...edit,checks:undefined}]});
  await q.tick();
  const step = b.steps[0];
  fs.writeFileSync(path.join(b.dir,'soma.mjs'),'export const soma = (a,b) => a +');
  b.validation = {snapshot:'versao-anterior',tests:['Prova externa antiga.']};
  b.status = 'paused';
  step.status = 'paused';
  b.reason = 'A cópia mudou durante a interrupção. Confira os arquivos e os testes antes de retomar.';
  q.action({action:'declareChecks',id:b.id,stepId:step.id,revision:b.revision,checks:[check]},true);
  assert.equal(b.status,'queued');
  assert.equal(b.validation,undefined);
  await q.tick();
  assert.equal(b.status,'done',b.reason);
  assert.equal(runs.at(-1),'export const soma = (a,b) => a +');
  assert.equal(step.log.at(-1).validation.by,'rodizio');
});

integration('declarar verificações num lote parado retoma a etapa pelo comando local', async t => {
  let declared = false;
  const runs = [];
  const {q,approve} = setup(t,async({batch})=>{
    runs.push(1);
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b;\n');
    return declared ? ok() : ok({blocker:'external',pending:['Falta rodar soma.test.mjs fora da cópia.']});
  },async()=>passing);
  const b = approve({steps:[{...edit,checks:undefined}]});
  await q.tick();
  assert.equal(b.status,'needs_changes');
  const step = b.steps[0];
  const input = {action:'declareChecks',id:b.id,stepId:step.id,revision:b.revision,checks:[check],manual:['Abrir no macOS.']};
  assert.throws(()=>q.action(input),/comando local/);
  assert.throws(()=>q.action({...input,revision:'antiga'},true),/revisão atual/);
  assert.throws(()=>q.action({...input,checks:[{...check,runner:'cargo'}]},true),/verificação declarada/);
  declared = true;
  q.action(input,true);
  assert.deepEqual(step.checks.map(c=>c.name),['unidade']);
  assert.deepEqual(step.manual,['Abrir no macOS.']);
  assert.equal(b.status,'queued');
  assert.equal(step.status,'pending');
  await q.tick();
  assert.equal(b.status,'done');
  assert.equal(runs.length,2);
  assert.equal(step.log.at(-1).validation.by,'rodizio');
});

integration('o teste pode criar arquivos dentro do projeto sem mudar a cópia entregue', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-run-overlay-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  repo(project);
  fs.writeFileSync(path.join(project,'grava.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\n"+
    "test('grava no projeto',()=>{ const d = fs.mkdtempSync('./tmp-'); fs.writeFileSync(d+'/x','1');"+
    " fs.writeFileSync('soma.mjs','mudado'); assert.equal(fs.readFileSync(d+'/x','utf8'),'1'); });\n");
  const before = execFileSync('git',['-C',project,'status','--porcelain','-uall']).toString();
  const out = path.join(home,'saida');
  fs.mkdirSync(out);
  const r = await runChecks({batch:{project,dir:project},checks:[{name:'grava',runner:'node',cwd:'.',files:['grava.test.mjs']}],out,launch:execute});
  assert.equal(r.ok,true,JSON.stringify(r.failed));
  assert.equal(execFileSync('git',['-C',project,'status','--porcelain','-uall']).toString(),before);
  assert.equal(fs.readFileSync(path.join(project,'soma.mjs'),'utf8'),'export const soma = (a,b) => a - b;\n');
});

integration('o Rodízio roda as verificações declaradas na cópia, sem rede, e devolve a saída da falha', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-run-checks-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  repo(project);
  const out = path.join(home,'saida');
  fs.mkdirSync(out);
  const batch = {project,dir:project};
  const failed = await runChecks({batch,checks:[check],out,launch:execute});
  assert.equal(failed.ok,false);
  assert.equal(failed.failed[0].name,'unidade');
  assert.notEqual(failed.failed[0].code,0);
  assert.match(failed.failed[0].tail,/4/);
  assert.match(failed.fingerprint,/^[a-f0-9]{64}$/);
  fs.writeFileSync(path.join(project,'soma.mjs'),'export const soma = (a,b) => a + b;\n');
  const passed = await runChecks({batch,checks:[check],out,launch:execute});
  assert.equal(passed.ok,true);
  assert.deepEqual(passed.failed,[]);
  assert.match(passed.tests[0],/unidade.*Casos aprovados, 1/);
  assert.equal(passed.folder,path.join(out,'verificacoes'));
  assert.ok(fs.readdirSync(passed.folder).some(f=>f.endsWith('.json')));
});

integration('o banco descartável chega ao teste só pelo socket e com a URL padrão', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-db-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  const git = repo(project);
  fs.writeFileSync(path.join(project,'banco.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport net from 'node:net';\n"+
    "test('banco',async()=>{\n  assert.equal(process.env.DATABASE_URL,'postgresql://rodizio_test@/rodizio_test?host=/db');\n"+
    "  const s=net.connect('/db/.s.PGSQL.5432');\n  const data=await new Promise((ok,no)=>{s.on('data',d=>ok(String(d)));s.on('error',no);});\n"+
    "  assert.equal(data,'pong');\n  s.destroy();\n});\n");
  git('add','.');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','banco');
  const out = path.join(home,'saida');
  fs.mkdirSync(out);
  const events = [];
  const database = {async start(dir) {
    const socket = path.join(dir,'pg');
    fs.mkdirSync(socket,{mode:0o700});
    const server = net.createServer(c=>c.end('pong'));
    await new Promise(r=>server.listen(path.join(socket,'.s.PGSQL.5432'),r));
    events.push('start');
    return {socket,stop:async()=>{ events.push('stop'); await new Promise(r=>server.close(r)); }};
  }};
  const result = await runChecks({batch:{project,dir:project},out,launch:execute,database,
    checks:[{name:'banco',runner:'node',cwd:'.',files:['banco.test.mjs'],services:['postgres']}]});
  assert.equal(result.ok,true,JSON.stringify(result.failed));
  assert.deepEqual(events,['start','stop']);
});

integration('a primeira rodada guarda a sessão do Codex e a correção retoma a mesma sessão', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-sessao-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  repo(project);
  const codexHome = path.join(home,'1-codex'), first = path.join(home,'1'), second = path.join(home,'1','rodada-1');
  for (const d of [codexHome,first,second]) fs.mkdirSync(d,{recursive:true});
  const step = {...plan({steps:[edit]}).steps[0],prefer:'codex'};
  const seen = [];
  const worker = createWorker({meters:{profileDir:()=>home},launch:async(box,command)=>{
    seen.push({box,command});
    if (seen.length === 1) {
      fs.writeFileSync(path.join(first,'ENTREGA.md'),report());
      fs.writeFileSync(path.join(first,'estado.txt'),'codex saiu com 0');
      fs.writeFileSync(path.join(first,'eventos.jsonl'),'{"type":"thread.started","thread_id":"sessao-abc"}\n');
      return {code:0,stdout:''};
    }
    fs.writeFileSync(path.join(second,'ENTREGA.md'),report({summary:'Corrigido'}));
    return {code:0,stdout:'{"type":"turn.completed","usage":{"input_tokens":30,"cached_input_tokens":10,"output_tokens":5}}\n'};
  }});
  const batch = {version:3,title:'Lote',dir:project,steps:[step]};
  const initial = await worker({batch,step,agent:'codex',out:first,codexHome});
  assert.equal(initial.ok,true);
  assert.equal(initial.session,'sessao-abc');
  const args = seen[0].box.args;
  const bind = args.findIndex((a,i)=>a==='--bind' && args[i+1]===codexHome && args[i+2]==='/home/worker/.codex');
  const auth = args.findIndex((a,i)=>a==='--ro-bind' && args[i+2]==='/home/worker/.codex/auth.json');
  assert.ok(bind > 0 && auth > bind);
  assert.equal(seen[0].box.env.RODIZIO_SESSIONS,'1');
  const resumed = await worker({batch,step,agent:'codex',out:second,codexHome,
    resume:{session:'sessao-abc',prompt:'Corrija a falha de unidade.',round:1}});
  const command = seen[1].command;
  assert.deepEqual(command.slice(0,4),['/opt/bin/runner','exec','resume','sessao-abc']);
  assert.ok(command.includes('--json') && command.includes('--ignore-user-config'));
  assert.equal(command[command.indexOf('-o')+1],'/delivery/ENTREGA.md');
  assert.equal(command[command.indexOf('-m')+1],step.model);
  assert.ok(command.includes('sandbox_mode="workspace-write"'));
  assert.match(command.at(-1),/Corrija a falha de unidade/);
  assert.equal(resumed.ok,true);
  assert.equal(resumed.session,'sessao-abc');
  assert.equal(resumed.usage.input,30);
  assert.match(resumed.message,/Corrigido/);
  assert.match(fs.readFileSync(path.join(second,'eventos.jsonl'),'utf8'),/turn\.completed/);
});

integration('o executor recebe as dependências declaradas somente para leitura', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-deps-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  repo(project);
  fs.mkdirSync(path.join(project,'node_modules','vitest'),{recursive:true});
  const out = path.join(home,'1');
  fs.mkdirSync(out);
  const step = {...plan({steps:[{...edit,checks:[{...check,runner:'vitest'}]}]}).steps[0],prefer:'codex'};
  let box;
  const worker = createWorker({meters:{profileDir:()=>home},launch:async b=>{
    box = b;
    fs.writeFileSync(path.join(out,'ENTREGA.md'),report());
    fs.writeFileSync(path.join(out,'estado.txt'),'codex saiu com 0');
    return {code:0};
  }});
  await worker({batch:{version:3,title:'Lote',project,dir:project,steps:[step]},step,agent:'codex',out,codexHome:path.join(home,'c')});
  const i = box.args.findIndex((a,n)=>a==='--ro-bind' && box.args[n+2]==='/project/node_modules');
  assert.ok(i > 0);
  assert.equal(box.args[i+1],path.join(project,'node_modules'));
});

integration('o wrapper do executor só mantém a sessão quando o Rodízio pede', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-wrapper-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'codex'),'#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n',{mode:0o755});
  const run = env => execFileSync('bash',[path.join(root,'bin/rodizio-worker'),'exec','--ephemeral','--json','pedido'],
    {env:{PATH:dir+':/usr/bin:/bin',...env},encoding:'utf8'}).split('\n');
  assert.ok(run({}).includes('--ephemeral'));
  const kept = run({RODIZIO_SESSIONS:'1'});
  assert.ok(!kept.includes('--ephemeral'));
  assert.ok(kept.includes('--json') && kept.includes('pedido'));
});

integration('o Bun roda como verificação declarada com as dependências do projeto', t => {
  const bun = [process.env.HOME+'/.bun/bin/bun','/usr/bin/bun'].find(f=>fs.existsSync(f));
  if (!bun) return t.skip('Requer o Bun local.');
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-bun-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  repo(project);
  fs.writeFileSync(path.join(project,'a.test.ts'),'');
  fs.mkdirSync(path.join(project,'node_modules'));
  const copy = path.join(home,'copia');
  fs.cpSync(project,copy,{recursive:true,filter:f=>!f.includes('node_modules')});
  const {box,command} = testBox({project},copy,{runner:'bun',cwd:'.',files:['a.test.ts']});
  assert.deepEqual(command,['bun','test','a.test.ts']);
  const i = box.args.findIndex((a,n)=>a==='--ro-bind' && box.args[n+2]==='/opt/bin/bun');
  assert.equal(fs.realpathSync(box.args[i+1]),fs.realpathSync(bun));
  assert.ok(box.args.some((a,n)=>a==='--ro-bind' && box.args[n+2]==='/project/node_modules'));
  assert.equal(passedCount('bun',{code:0,stdout:' 5 pass\n 0 fail\n'}),5);
  assert.equal(passedCount('bun',{code:1,stdout:' 5 pass\n 1 fail\n'}),0);
  assert.equal(passedCount('bun',{code:0,stdout:'',stderr:'(pass) caso\n\n 123 pass\n 0 fail\nRan 123 tests across 3 files.\n'}),123);
});

// Same shape as a real pnpm monorepo: pnpm keeps each package in the root store, apps/be/node_modules only holds
// links into it, and a workspace package (packages/contracts) resolves its own dependencies from its node_modules.
integration('o Vitest roda num workspace do pnpm, com o depósito da raiz e as dependências dos outros pacotes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-pnpm-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  repo(project);
  const write = (file,text) => {
    fs.mkdirSync(path.dirname(path.join(project,file)),{recursive:true});
    fs.writeFileSync(path.join(project,file),text);
  };
  const link = (file,target) => {
    fs.mkdirSync(path.dirname(path.join(project,file)),{recursive:true});
    fs.symlinkSync(target,path.join(project,file));
  };
  write('pnpm-workspace.yaml',"packages:\n  - 'apps/*'\n  - 'packages/*'\n");
  write('package.json','{"name":"raiz","private":true}\n');
  write('apps/be/package.json','{"name":"be","type":"module"}\n');
  write('apps/be/test/a.test.mjs',"import { z } from '@x/contracts';\nif (z !== 'zod') throw new Error('zod errado');\n");
  write('packages/contracts/package.json','{"name":"@x/contracts","type":"module","exports":"./src/index.mjs"}\n');
  write('packages/contracts/src/index.mjs',"export { z } from 'zod';\n");
  const store = 'node_modules/.pnpm/';
  write(store+'vitest@1/node_modules/vitest/package.json','{"name":"vitest","type":"module"}\n');
  write(store+'vitest@1/node_modules/vitest/vitest.mjs',"import path from 'node:path';\nawait import(path.resolve(process.argv.at(-1)));\n"+
    "console.log(' Test Files  1 passed (1)\\n      Tests  1 passed (1)');\n");
  write(store+'zod@1/node_modules/zod/package.json','{"name":"zod","type":"module","exports":"./index.mjs"}\n');
  write(store+'zod@1/node_modules/zod/index.mjs',"export const z = 'zod';\n");
  link('apps/be/node_modules/vitest','../../../'+store+'vitest@1/node_modules/vitest');
  link('apps/be/node_modules/@x/contracts','../../../../packages/contracts');
  link('packages/contracts/node_modules/zod','../../../'+store+'zod@1/node_modules/zod');
  const copy = path.join(home,'copia');
  fs.cpSync(project,copy,{recursive:true,verbatimSymlinks:true,filter:f=>!f.includes('node_modules')});
  const {box,command} = testBox({project},copy,{runner:'vitest',cwd:'apps/be',files:['test/a.test.mjs']});
  const result = await execute(box,command,'');
  assert.equal(result.code,0,result.stdout+result.stderr);
  assert.equal(passedCount('vitest',result),1);
});

test('a verificação pode pedir os testes que a etapa criou ou alterou, com ou sem arquivos fixos', () => {
  let steps;
  assert.doesNotThrow(()=>{ steps = plan({steps:[{...edit,checks:[{name:'novos',runner:'node',cwd:'.',changed:true},
    {name:'fixos e novos',runner:'node',cwd:'.',changed:true,files:['soma.test.mjs']}]}]}).steps; });
  assert.deepEqual(steps[0].checks.map(c=>[c.changed,c.files]),[[true,[]],[true,['soma.test.mjs']]]);
  assert.throws(()=>plan({steps:[{...edit,checks:[{name:'x',runner:'node',cwd:'.',changed:'sim'}]}]}),/verificação declarada/);
  assert.throws(()=>plan({steps:[{...edit,checks:[{name:'x',runner:'node',cwd:'.'}]}]}),/verificação declarada/);
});

test('o executor sabe que o Rodízio vai rodar os testes que ele criar ou alterar', () => {
  const steps = plan({steps:[{...edit,checks:[{name:'novos',runner:'pytest',cwd:'api',changed:true,files:['tests/test_a.py']}]}]}).steps;
  const {prompt} = instructions({title:'Lote',context:'',steps},steps[0]);
  assert.match(prompt,/novos: pytest em api, tests\/test_a\.py e os testes que você criar ou alterar nesta pasta/);
  assert.match(prompt,/Crie ou altere os testes do que você mudar/);
});

// Lot copy with a base commit, plus edits the step made after it.
function changedCopy(t, edits) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-changed-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const git = repo(dir);
  const base = git('rev-parse','HEAD').toString().trim();
  for (const [file,text] of Object.entries(edits)) {
    fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true});
    fs.writeFileSync(path.join(dir,file),text);
  }
  const launches = [];
  const launch = async (box,command) => { launches.push(command); return {code:0,stdout:'# pass 3\n'}; };
  const out = path.join(dir,'..',path.basename(dir)+'-saida');
  t.after(()=>fs.rmSync(out,{recursive:true,force:true}));
  return {batch:{project:dir,dir,base},launch,launches,out};
}

integration('o Rodízio roda os testes que a etapa criou ou alterou e ignora o resto', async t => {
  const c = changedCopy(t,{'soma.test.mjs':'// alterado\n','sub/novo.test.mjs':'// novo\n','soma.mjs':'// código\n','sub/notas.md':'x\n'});
  const r = await runChecks({batch:c.batch,checks:[{name:'novos',runner:'node',cwd:'.',changed:true}],out:c.out,launch:c.launch});
  assert.equal(r.ok,true,JSON.stringify(r.failed));
  assert.equal(c.launches.length,1);
  assert.deepEqual(c.launches[0].filter(a=>a.endsWith('.mjs')).sort(),['soma.test.mjs','sub/novo.test.mjs']);
  assert.match(r.tests[0],/^novos: /);
});

integration('sem teste criado ou alterado a verificação falha e pede os testes ao executor', async t => {
  const c = changedCopy(t,{'soma.mjs':'// só código\n'});
  const r = await runChecks({batch:c.batch,checks:[{name:'novos',runner:'node',cwd:'.',changed:true}],out:c.out,launch:c.launch});
  assert.equal(r.ok,false);
  assert.equal(c.launches.length,0);
  assert.equal(r.failed[0].name,'novos');
  assert.match(r.failed[0].tail,/não criou nem alterou testes/);
  const fixed = await runChecks({batch:c.batch,checks:[{name:'novos',runner:'node',cwd:'.',changed:true,files:['soma.test.mjs']}],
    out:c.out,launch:c.launch});
  assert.equal(fixed.ok,true);
  assert.deepEqual(c.launches[0].filter(a=>a.endsWith('.mjs')),['soma.test.mjs']);
});

integration('a verificação deixa de fora dos testes alterados os arquivos listados em exclude', async t => {
  const c = changedCopy(t,{'soma.test.mjs':'// alterado\n','sub/novo.test.mjs':'// novo\n'});
  const r = await runChecks({batch:c.batch,checks:[{name:'novos',runner:'node',cwd:'.',changed:true,exclude:['soma.test.mjs']}],
    out:c.out,launch:c.launch});
  assert.equal(r.ok,true,JSON.stringify(r.failed));
  assert.deepEqual(c.launches[0].filter(a=>a.endsWith('.mjs')),['sub/novo.test.mjs']);
  assert.throws(()=>plan({steps:[{...edit,checks:[{...check,exclude:['soma.test.mjs']}]}]}),/verificação declarada/);
});

integration('muitos testes alterados rodam em grupos que cabem no limite do comando', async t => {
  const edits = Object.fromEntries(Array.from({length:14},(_,i)=>['testes/caso-numero-'+String(i).padStart(2,'0')+'.test.mjs','// '+i+'\n']));
  const c = changedCopy(t,edits);
  const r = await runChecks({batch:c.batch,checks:[{name:'novos',runner:'node',cwd:'.',changed:true}],out:c.out,launch:c.launch});
  assert.equal(r.ok,true,JSON.stringify(r.failed));
  assert.ok(c.launches.length >= 2);
  assert.equal(c.launches.flat().filter(a=>a.endsWith('.test.mjs')).length,14);
  assert.deepEqual(r.tests.map(l=>l.split(':')[0]),c.launches.map((_,i)=>'novos ('+(i+1)+'/'+c.launches.length+')'));
});

test('o preparo do pytest aceita só um módulo Python com argumentos simples', () => {
  const py = {name:'api',runner:'pytest',cwd:'api',files:['tests/test_a.py'],services:['postgres']};
  const step = plan({steps:[{...edit,checks:[{...py,setup:['alembic','upgrade','head']}]}]}).steps[0];
  assert.deepEqual(step.checks[0].setup,['alembic','upgrade','head']);
  const bad = c => () => plan({steps:[{...edit,checks:[{...py,...c}]}]});
  assert.throws(bad({setup:['os; rm','-rf']}),/verificação declarada/);
  assert.throws(bad({setup:['alembic','upgrade head']}),/verificação declarada/);
  assert.throws(bad({setup:[]}),/verificação declarada/);
  assert.throws(()=>plan({steps:[{...edit,checks:[{...check,setup:['alembic']}]}]}),/verificação declarada/);
});

integration('o preparo roda antes dos testes no mesmo banco e a falha dele impede os testes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-setup-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  const git = repo(project);
  fs.mkdirSync(path.join(project,'api','tests'),{recursive:true});
  fs.writeFileSync(path.join(project,'api','tests','test_a.py'),'def test_a():\n    assert True\n');
  git('add','.');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','api');
  fs.mkdirSync(path.join(project,'api','.venv','bin'),{recursive:true});
  fs.symlinkSync(fs.realpathSync('/usr/bin/python3'),path.join(project,'api','.venv','bin','python'));
  const database = {async start(dir) {
    const socket = path.join(dir,'pg');
    fs.mkdirSync(socket,{recursive:true});
    return {socket,stop:async()=>{}};
  }};
  const checks = [{name:'api',runner:'pytest',cwd:'api',files:['tests/test_a.py'],services:['postgres'],setup:['alembic','upgrade','head']}];
  const calls = [];
  const launch = setupCode => async (box,command) => {
    calls.push({command,db:box.args.some((a,i)=>a==='--ro-bind' && box.args[i+2]==='/db'),url:box.env.DATABASE_URL});
    return command.includes('alembic') ? {code:setupCode,stdout:'',stderr:setupCode ? 'falhou a migração' : ''} : {code:0,stdout:'1 passed in 0.01s'};
  };
  const out = path.join(home,'saida');
  fs.mkdirSync(out);
  const passed = await runChecks({batch:{project,dir:project},checks,out,launch:launch(0),database});
  assert.equal(passed.ok,true,JSON.stringify(passed.failed));
  assert.deepEqual(calls.map(c=>c.command.slice(0,6)),[
    ['/opt/venv/bin/python','-B','-m','alembic','upgrade','head'],
    ['/opt/venv/bin/python','-B','-m','pytest','-p','no:cacheprovider']]);
  assert.ok(calls.every(c=>c.db && c.url==='postgresql://rodizio_test@/rodizio_test?host=/db'));
  calls.length = 0;
  const failed = await runChecks({batch:{project,dir:project},checks,out,launch:launch(1),database});
  assert.equal(failed.ok,false);
  assert.equal(calls.length,1);
  assert.equal(failed.failed[0].name,'api (preparo)');
  assert.match(failed.failed[0].tail,/falhou a migração/);
});

integration('a revisão do Opus recebe no pedido as evidências grandes, porque o Claude só lê /project', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-evidencias-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projeto');
  repo(project);
  const marker = 'prova-da-etapa-' + 'x'.repeat(30000);
  const batch = {...plan({critical:true,steps:[edit]}),title:'Lote',dir:project,context:marker};
  const review = batch.steps.find(s => s.category === 'review');
  const implementation = batch.steps.find(s => s.category !== 'review');
  assert.equal(review.prefer,'claude');
  const inputs = {};
  const worker = createWorker({meters:{profileDir:()=>home},launch:async(box,command,input)=>{
    if (command[0] === 'claude') {
      inputs.claude = input;
      return {code:0,stdout:JSON.stringify({subtype:'success',modelUsage:{[OPUS]:{}},result:report({verdict:'approve'})})};
    }
    inputs.codex = fs.readFileSync(path.join(home,'codex','pedido.md'),'utf8');
    fs.writeFileSync(path.join(home,'codex','ENTREGA.md'),report());
    fs.writeFileSync(path.join(home,'codex','estado.txt'),'codex saiu com 0');
    return {code:0};
  }});
  for (const name of ['claude','codex']) fs.mkdirSync(path.join(home,name));
  const reviewed = await worker({batch,step:review,agent:'claude',out:path.join(home,'claude')});
  assert.equal(reviewed.ok,true);
  assert.ok(inputs.claude.includes(marker),'o pedido do Opus precisa trazer as evidências inteiras');
  assert.doesNotMatch(inputs.claude,/leia \/delivery\/evidencias\.json/);
  assert.ok(fs.readFileSync(path.join(home,'claude','evidencias.json'),'utf8').includes(marker));
  // The Codex reads /delivery, so its request keeps pointing at the file.
  await worker({batch,step:implementation,agent:'codex',out:path.join(home,'codex')});
  assert.match(inputs.codex,/leia \/delivery\/evidencias\.json/);
  assert.ok(!inputs.codex.includes(marker));
});

integration('o desligamento da máquina derruba a unidade antes do serviço e a etapa com verificações retoma sozinha', async t => {
  const { configureAutonomy } = await import('../src/fila/autonomy.mjs');
  let calls = 0, stopping;
  const {q,opts,approve,project,home} = setup(t, async ({batch}) => {
    calls++;
    if (calls === 1) {
      fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a +1');
      // systemd stops the step's unit first (it is ordered after the service) and the service a few milliseconds later.
      setTimeout(() => { stopping = q.shutdown(); }, 20);
      throw Object.assign(new Error('A unidade isolada encerrou inesperadamente. Confira os limites e o registro da tentativa.'),{isolation:true});
    }
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'export const soma = (a,b) => a + b;\n');
    return ok();
  }, async () => passing);
  configureAutonomy(home,['ativar',project],q.view());
  const {id} = approve({steps:[{...edit,load:'light'}]});
  await q.tick();
  await stopping;
  const stopped = q.data.batches.find(x => x.id === id);
  assert.equal(stopped.status,'waiting',stopped.reason);
  assert.equal(stopped.steps[0].log[0].verdict,'interrupted');
  assert.equal(stopped.pausedBy,undefined);
  const again = new Queue(opts);
  const b = () => again.data.batches.find(x => x.id === id);
  for (let i = 0; i < 4 && !['done','paused','needs_changes'].includes(b().status); i++) await again.tick();
  assert.equal(b().status,'done',b().reason);
  assert.equal(calls,2);
  assert.equal(b().steps[0].log[1].validation.by,'rodizio');
});

integration('a unidade que cai sem o serviço parar continua pausando o lote', async t => {
  let calls = 0;
  const {q,approve} = setup(t, async () => {
    calls++;
    throw Object.assign(new Error('A unidade isolada encerrou inesperadamente. Confira os limites e o registro da tentativa.'),{isolation:true});
  }, async () => passing);
  q.unitGrace = 50;
  const {id} = approve({steps:[{...edit,load:'light'}]});
  const started = Date.now();
  await q.tick();
  const b = q.data.batches.find(x => x.id === id);
  assert.equal(calls,1);
  assert.equal(b.status,'paused');
  assert.equal(b.pausedBy,'unit');
  assert.match(b.reason,/encerrou inesperadamente/);
  assert.equal(b.steps[0].log[0].verdict,'error');
  assert.ok(Date.now() - started < 5000);
});

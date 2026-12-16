import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { OPUS, presets } from '../src/fila/plan.mjs';

const [major,minor] = process.versions.node.split('.').map(Number);
const linux = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13);
const integration = linux ? test : test.skip;
const { Queue } = linux ? await import('../src/fila/queue.mjs') : {};

const edit = {title:'Corrigir a lista',prompt:'Corrija a lista.',mode:'write',category:'routine',criteria:['A lista termina em azul.']};
const report = (d={}) => JSON.stringify({summary:'Feito',checks:[{ok:true,evidence:'cores.txt linha 2'}],
  pending:[],files:['cores.txt'],decisions:[],tests:['Conferência local.'],...d});
const ok = (d={}) => ({ok:true,message:report(d),usage:{input:20,output:8},session:'sessao-1'});
const ready = () => [
  {id:'principal',provider:'claude',state:'ready',email:'claude@example.com'},
  {id:'codex',provider:'codex',state:'ready',email:'codex@example.com',
    models:Object.values(presets).map(p=>({model:p.model,efforts:[p.effort]}))},
];
const reason = 'A revisão anterior não leu as provas por um defeito do Rodízio, já corrigido.';

function setup(t, run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-agente-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'original');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git',['-C',project,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args]);
  git('init','-q');
  fs.writeFileSync(path.join(project,'cores.txt'),'areia\nazul\n');
  git('add','cores.txt');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','base');
  const accounts = ready();
  const opts = {home,run,meters:{view:()=>accounts,profileDir:()=>home},refresh:async()=>{},
    ledger:{summary:()=>({available:50,batchAvailable:10})}};
  const q = new Queue(opts);
  function approve(input={}) {
    const {id,revision} = q.draft({project,title:'Lote',steps:[edit],...input});
    const b = q.data.batches.find(x => x.id === id);
    q.action({action:'approve',id,revision,preferences:b.steps.map(s=>s.prefer),profile:b.profile,ergo:b.ergo});
    return b;
  }
  return {q,approve};
}

// The edit passes and the final review by the Opus asks for changes, like the lots stopped on 16/12.
async function stoppedAtReview(t) {
  const calls = {edit:0,review:0};
  const ctx = setup(t, async ({step}) => {
    if (step.category === 'review') {
      calls.review++;
      return {...ok({verdict:calls.review === 1 ? 'changes' : 'approve'}),confirmedModel:OPUS};
    }
    calls.edit++;
    return ok();
  });
  const b = ctx.approve({critical:true});
  for (let i = 0; i < 6 && b.status !== 'needs_changes'; i++) await ctx.q.tick();
  assert.equal(b.status,'needs_changes',b.reason);
  assert.equal(b.steps.at(-1).category,'review');
  assert.equal(b.steps.at(-1).status,'needs_changes');
  b.evidenceWait = 'Validação externa necessária. Aguardando testes da versão atual, sem repetir a edição.';
  return {...ctx,b,calls};
}

integration('o comando local refaz só a revisão final parada e registra o que fez', async t => {
  const {q,b,calls} = await stoppedAtReview(t);
  const review = b.steps.at(-1);
  q.action({action:'rerunReview',id:b.id,revision:b.revision,reason},true);
  assert.equal(b.status,'queued');
  assert.match(b.reason,/^Revisão final refeita pelo comando local/);
  assert.doesNotMatch(q.data.events[0].message,/aprovada/);
  assert.equal(review.status,'pending');
  assert.equal(review.feedback,reason);
  assert.equal(b.steps[0].status,'done');
  assert.equal(b.evidenceWait,undefined);
  const entry = q.data.agentLog.at(-1);
  assert.equal(entry.id,b.id);
  assert.equal(entry.action,'rerunReview');
  assert.equal(entry.reason,reason);
  assert.equal(entry.title,'Lote');
  assert.ok(Number.isInteger(entry.at));
  for (let i = 0; i < 6 && b.status !== 'done'; i++) await q.tick();
  assert.equal(b.status,'done',b.reason);
  assert.deepEqual(calls,{edit:1,review:2});
});

integration('refazer a revisão recusa o painel, a revisão velha, a cópia alterada e a unidade rodando', async t => {
  const {q,b} = await stoppedAtReview(t);
  const request = {action:'rerunReview',id:b.id,revision:b.revision,reason};
  assert.throws(()=>q.action(request,false),/comando local/);
  assert.throws(()=>q.action({...request,revision:'antiga'},true),/mudou/);
  assert.throws(()=>q.action({...request,reason:''},true),/motivo/);
  q.jobs.set(b.id,{});
  assert.throws(()=>q.action(request,true),/unidade/);
  q.jobs.delete(b.id);
  fs.writeFileSync(path.join(b.dir,'cores.txt'),'mudou\n');
  assert.throws(()=>q.action(request,true),/Cópia modificada/);
  assert.equal(b.status,'needs_changes');
  assert.equal(q.data.agentLog?.length ?? 0,0);
});

integration('refazer a revisão recusa lote parado numa etapa de edição', async t => {
  const {q,approve} = setup(t, async () => ok({pending:['Faltou conferir a última linha.'],checks:[{ok:false,evidence:'Sem prova.'}]}));
  const b = approve({critical:true});
  for (let i = 0; i < 6 && b.status !== 'needs_changes'; i++) await q.tick();
  assert.equal(b.status,'needs_changes',b.reason);
  assert.equal(b.steps.find(s => s.status !== 'done').mode,'write');
  assert.throws(()=>q.action({action:'rerunReview',id:b.id,revision:b.revision,reason},true),/revisão final/);
  assert.equal(b.status,'needs_changes');
});

integration('a unidade que cai marca a pausa, e o comando local retoma só essa pausa', async t => {
  let calls = 0;
  const {q,approve} = setup(t, async () => {
    calls++;
    if (calls === 1)
      throw Object.assign(new Error('A unidade isolada encerrou inesperadamente. Confira os limites e o registro da tentativa.'),{isolation:true});
    return ok();
  });
  q.unitGrace = 20;
  const b = approve();
  await q.tick();
  assert.equal(b.status,'paused');
  assert.equal(b.pausedBy,'unit');
  assert.throws(()=>q.action({action:'resumeAfterCrash',id:b.id,revision:b.revision},false),/comando local/);
  assert.throws(()=>q.action({action:'resumeAfterCrash',id:b.id,revision:'antiga'},true),/mudou/);
  q.action({action:'resumeAfterCrash',id:b.id,revision:b.revision},true);
  assert.equal(b.status,'queued');
  assert.equal(b.steps[0].status,'pending');
  assert.equal(b.pausedBy,undefined);
  const entry = q.data.agentLog.at(-1);
  assert.equal(entry.action,'resumeAfterCrash');
  assert.equal(entry.id,b.id);
  for (let i = 0; i < 4 && b.status !== 'done'; i++) await q.tick();
  assert.equal(b.status,'done',b.reason);
});

integration('pausa sem a marca da unidade continua com o dono', async t => {
  const {q,approve} = setup(t, async () => ok());
  const b = approve();
  b.status = 'paused';
  b.steps[0].status = 'paused';
  assert.throws(()=>q.action({action:'resumeAfterCrash',id:b.id,revision:b.revision},true),/unidade/);
  assert.equal(b.status,'paused');
});

integration('o registro do que o agente fez guarda as 20 entradas mais novas', async t => {
  const {q,b} = await stoppedAtReview(t);
  q.data.agentLog = Array.from({length:20},(_,i)=>({at:i,id:'antigo'+i,title:'Antigo',action:'rerunReview',reason:'x'}));
  q.action({action:'rerunReview',id:b.id,revision:b.revision,reason},true);
  assert.equal(q.data.agentLog.length,20);
  assert.equal(q.data.agentLog[0].id,'antigo1');
  assert.equal(q.data.agentLog.at(-1).id,b.id);
});


// A disposable service and HOME, like test/fila-cancel.test.mjs. The CLI talks to it without the panel's Origin.
integration('os comandos revisar e retomar chegam à fila pelo terminal e recusam o pedido incompleto', async t => {
  const { start } = await import('../src/fila/server.mjs');
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-agente-cli-'));
  const home = path.join(root,'.rodizio-fila');
  fs.mkdirSync(home,{mode:0o700});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const project = path.join(root,'repo');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git',['-C',project,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args]);
  git('init','-q');
  fs.writeFileSync(path.join(project,'cores.txt'),'areia\nazul\n');
  git('add','cores.txt');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','base');
  const accounts = ready();
  let reviews = 0;
  const service = await start({home, auto:false, notify:()=>{},
    meters:{view:()=>accounts, profileDir:()=>home, refresh:async()=>accounts},
    run:async ({step}) => step.category === 'review'
      ? {...ok({verdict:++reviews === 1 ? 'changes' : 'approve'}),confirmedModel:OPUS} : ok()});
  t.after(()=>service.close());
  const q = service.queue;
  const {id,revision} = q.draft({project,title:'Lote',steps:[edit],critical:true});
  const b = q.data.batches.find(x => x.id === id);
  q.action({action:'approve',id,revision,preferences:b.steps.map(s=>s.prefer),profile:b.profile,ergo:b.ergo});
  for (let i = 0; i < 6 && b.status !== 'needs_changes'; i++) await q.tick();
  assert.equal(b.status,'needs_changes',b.reason);
  const cli = async (...args) => (await promisify(execFile)(process.execPath,['bin/rodizio-fila',...args],
    {env:{HOME:root,PATH:process.env.PATH},timeout:10000})).stdout;
  const help = await cli('--help');
  assert.match(help,/rodizio revisar ID --motivo/);
  assert.match(help,/rodizio retomar ID/);
  for (const bad of [['revisar',id],['revisar',id,'--motivo'],['revisar',id,'--motivo',' '],['revisar',id.slice(0,6),'--motivo','x'],
    ['revisar',id,'--motivo','x','outro'],['retomar',id,'--motivo','x'],['revisar','ffffffffffffffff','--motivo','x']])
    await assert.rejects(cli(...bad));
  assert.equal(b.status,'needs_changes');
  await assert.rejects(cli('retomar',id),/pausa causada pela queda da unidade/);
  const receipt = JSON.parse(await cli('revisar',id,'--motivo',reason,'--json'));
  assert.deepEqual(receipt,{id,action:'rerunReview',status:'queued'});
  assert.equal(b.steps.at(-1).status,'pending');
  assert.equal(b.steps.at(-1).feedback,reason);
  assert.equal(q.data.agentLog.at(-1).id,id);
});

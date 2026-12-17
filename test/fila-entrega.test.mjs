import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { presets } from '../src/fila/plan.mjs';
import { checkout, inspect, deliver } from '../src/fila/workspace.mjs';

const [major,minor] = process.versions.node.split('.').map(Number);
const linux = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13);
const integration = linux ? test : test.skip;
const { Queue } = linux ? await import('../src/fila/queue.mjs') : {};

const check = {name:'unidade',runner:'node',cwd:'.',files:['soma.test.mjs']};
const edit = {title:'Corrigir soma',prompt:'Corrija a soma.',mode:'write',category:'routine',
  criteria:['A soma retorna 4.'],checks:[check]};
const reading = {title:'Ler a soma',prompt:'Leia a soma.',mode:'read',category:'routine',criteria:['Cita a linha.']};
const report = JSON.stringify({summary:'Feito',checks:[{ok:true,evidence:'soma.mjs linha 1'}],pending:[],
  files:['soma.mjs','novo.txt'],decisions:[],tests:['node --test soma.test.mjs passou.']});
const ok = () => ({ok:true,message:report,usage:{input:20,output:8}});
const passing = {ok:true,tests:['unidade: node --test soma.test.mjs retornou 0. Casos aprovados, 1.'],failed:[]};
const accounts = [
  {id:'principal',provider:'claude',state:'ready',email:'claude@example.com'},
  {id:'codex',provider:'codex',state:'ready',email:'codex@example.com',
    models:Object.values(presets).map(p=>({model:p.model,efforts:[p.effort]}))},
];
const fixed = 'export const soma = (a,b) => a + b;';

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-entrega-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const project = path.join(root,'original');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git',['-C',project,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args],
    {encoding:'utf8'}).trim();
  git('init','-q','-b','principal');
  fs.writeFileSync(path.join(project,'soma.mjs'),'export const soma = (a,b) => a - b;\n');
  git('add','.');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','base');
  return {root,project,git};
}

function setup(t, run) {
  const {root,project,git} = repo(t);
  const q = new Queue({home:root,run,checkRunner:async()=>passing,meters:{view:()=>accounts,profileDir:()=>root},
    refresh:async()=>{},ledger:{summary:()=>({available:50,batchAvailable:10})}});
  function approve(input={}) {
    const {id,revision} = q.draft({project,title:'Soma',steps:[edit],...input});
    const b = q.data.batches[0];
    q.action({action:'approve',id,revision,preferences:b.steps.map(s=>s.prefer),profile:b.profile,ergo:b.ergo});
    return b;
  }
  return {q,approve,git};
}

// A lot copy accepted by the queue: the snapshot follows each accepted edit.
function lot(t) {
  const {root,project,git} = repo(t);
  const batch = {id:'0123456789abcdef',title:'Soma',project,base:git('rev-parse','HEAD'),steps:[]};
  batch.dir = checkout(root,batch);
  const accept = text => {
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),text);
    batch.snapshot = inspect(batch.dir).hash;
  };
  return {batch,accept,git};
}

integration('o lote concluído vira o branch rodizio/ID no projeto, sem checkout nem mudança na pasta', async t => {
  const {q,approve,git} = setup(t, async ({batch}) => {
    fs.writeFileSync(path.join(batch.dir,'soma.mjs'),fixed+'\n');
    fs.writeFileSync(path.join(batch.dir,'novo.txt'),'arquivo novo\n');
    return ok();
  });
  const head = git('rev-parse','HEAD');
  const b = approve();
  await q.tick();
  assert.equal(b.status,'done');
  const branch = 'rodizio/'+b.id;
  assert.equal(b.delivery?.branch,branch);
  assert.equal(git('rev-parse','refs/heads/'+branch),b.delivery?.commit);
  assert.equal(git('rev-parse',branch+'^'),b.base);
  assert.equal(git('show',branch+':soma.mjs'),fixed);
  assert.equal(git('show',branch+':novo.txt'),'arquivo novo');
  assert.match(git('log','-1','--format=%B',branch),new RegExp('^Soma\\n[\\s\\S]*'+b.id));
  assert.equal(git('rev-parse','HEAD'),head);
  assert.equal(git('branch','--show-current'),'principal');
  assert.equal(git('status','--porcelain'),'');
  assert.ok(q.data.events.some(e=>e.message.includes(branch)));
});

integration('o lote só de leitura não vira branch, nem pelo comando manual', async t => {
  const {q,approve,git} = setup(t, async () => ok());
  const b = approve({steps:[reading]});
  await q.tick();
  assert.equal(b.status,'done');
  assert.equal(b.delivery,undefined);
  assert.throws(()=>q.action({action:'deliver',id:b.id},true),/só de leitura/);
  assert.equal(git('branch','--list','rodizio/*'),'');
});

integration('a entrega manual recusa lote que não terminou e pedido que não vem do comando local', async t => {
  const {q,approve,git} = setup(t, async () => ok());
  const done = approve();
  await q.tick();
  assert.equal(done.status,'done');
  const queued = approve();
  assert.throws(()=>q.action({action:'deliver',id:queued.id},true),/ainda não terminou/);
  assert.throws(()=>q.action({action:'deliver',id:done.id},false),/comando local/);
  assert.equal(git('branch','--list','rodizio/'+queued.id),'');
});

integration('a nova entrega do mesmo lote avança o branch, e sem mudança não cria commit', t => {
  const {batch,accept,git} = lot(t);
  accept('v1\n');
  const first = deliver(batch,'Soma');
  assert.equal(first.branch,'rodizio/'+batch.id);
  assert.equal(git('rev-parse',first.branch+'^'),batch.base);
  batch.delivery = first;
  assert.equal(deliver(batch,'Soma').commit,first.commit);
  accept('v2\n');
  const second = deliver(batch,'Soma');
  assert.equal(git('rev-parse',second.branch+'^'),first.commit);
  assert.equal(git('rev-parse','refs/heads/'+second.branch),second.commit);
  assert.equal(git('show',second.branch+':soma.mjs'),'v2');
});

integration('um branch do lote mexido fora do Rodízio não é sobrescrito', t => {
  const {batch,accept,git} = lot(t);
  accept('v1\n');
  batch.delivery = deliver(batch,'Soma');
  git('branch','-f','rodizio/'+batch.id,batch.base);
  accept('v2\n');
  assert.throws(()=>deliver(batch,'Soma'),/mudou fora do Rodízio/);
  assert.equal(git('rev-parse','rodizio/'+batch.id),batch.base);
});

integration('a cópia alterada depois do aceite não vira branch', t => {
  const {batch,accept,git} = lot(t);
  accept('v1\n');
  fs.writeFileSync(path.join(batch.dir,'soma.mjs'),'mexida depois do aceite\n');
  assert.throws(()=>deliver(batch,'Soma'),/mudou depois do aceite/);
  assert.equal(git('branch','--list','rodizio/*'),'');
});

integration('a entrega conta os arquivos alterados sobre a base, também num registro antigo sem a contagem', t => {
  const {batch,accept} = lot(t);
  fs.writeFileSync(path.join(batch.dir,'novo.txt'),'arquivo novo\n');
  accept('v1\n');
  const first = deliver(batch,'Soma');
  assert.equal(first.changed,2);
  // A lot delivered by the previous version has the tree size in files and no count of changes.
  const { changed:_, ...old } = first;
  batch.delivery = old;
  const same = deliver(batch,'Soma');
  assert.equal(same.commit,first.commit);
  assert.equal(same.changed,2);
});

integration('rodizio entregar cria o branch de um lote concluído antes desta versão', async t => {
  const { start } = await import('../src/fila/server.mjs');
  const {root,project,git} = repo(t);
  const home = path.join(root,'.rodizio-fila');
  fs.mkdirSync(home,{mode:0o700});
  const service = await start({home,run:async()=>assert.fail('Não deveria executar'),auto:false,notify:()=>{},
    meters:{view:()=>accounts,profileDir:()=>home,refresh:async()=>accounts}});
  t.after(()=>service.close());
  const q = service.queue;
  const {id,revision} = q.draft({title:'Soma',project,steps:[edit]});
  const b = q.data.batches[0];
  q.action({action:'approve',id,revision,profile:b.profile,preferences:b.steps.map(s=>s.prefer),ergo:false});
  // Finished by an older version: done, with its accepted copy and no branch.
  b.dir = checkout(home,b);
  fs.writeFileSync(path.join(b.dir,'soma.mjs'),fixed+'\n');
  b.snapshot = inspect(b.dir).hash;
  for (const s of b.steps) s.status = 'done';
  b.status = 'done';
  q.save();
  const cli = async (...args) => (await promisify(execFile)(process.execPath,['bin/rodizio-fila',...args],
    {env:{HOME:root,PATH:process.env.PATH},timeout:10000})).stdout;
  const branch = 'rodizio/'+b.id;
  assert.match(await cli('entregar',b.id),new RegExp(branch+'.*, 1 arquivo alterado sobre a base\\. Nada foi enviado'));
  assert.equal(git('show',branch+':soma.mjs'),fixed);
  const again = JSON.parse(await cli('entregar',b.id,'--json'));
  assert.equal(again.branch,branch);
  assert.equal(again.commit,git('rev-parse',branch));
  assert.equal(again.changed,1);
});

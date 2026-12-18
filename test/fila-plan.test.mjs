import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { OPUS, plan, presets, dispatch, performance } from '../src/fila/plan.mjs';
import { instructions, assess, trace, usage } from '../src/fila/quality.mjs';
import { configureAutonomy, eligible, automaticCorrection } from '../src/fila/autonomy.mjs';
import { Governor } from '../src/fila/resources.mjs';
import { openUnit } from '../src/fila/unit.mjs';

const [major,minor] = process.versions.node.split('.').map(Number);
const linux = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13);
const integration = linux ? test : test.skip;
const { Queue } = linux ? await import('../src/fila/queue.mjs') : {};
const { createWorker } = linux ? await import('../src/fila/workers.mjs') : {};
const simple = {title:'Listar',prompt:'Leia a lista e indique a origem.',mode:'read',criteria:['Cita a linha correta.']};
const proof = {summary:'Encontrado',checks:[{ok:true,evidence:'cores.txt linha 2'}],pending:[],files:['cores.txt'],decisions:[],tests:[]};
const report = (d={}) => JSON.stringify({...proof,...d});
const ok = (d={}) => ({ok:true,message:report(d),usage:{input:20,output:8}});
const ready = () => [
  {id:'principal',provider:'claude',state:'ready',email:'claude@example.com'},
  {id:'codex',provider:'codex',state:'ready',email:'codex@example.com',
    models:Object.values(presets).map(p=>({model:p.model,efforts:[p.effort]}))},
];
function setup(t, run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-v3-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'original');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git',['-C',project,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args]);
  git('init','-q');
  fs.writeFileSync(path.join(project,'cores.txt'),'areia\nazul\n');
  git('add','cores.txt');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','base');
  const accounts = ready();
  const meters = {view:()=>accounts,profileDir:()=>home};
  const opts = {home,run,meters,refresh:async()=>{},ledger:{summary:()=>({available:50,batchAvailable:10})}};
  const q = new Queue(opts);
  const draft = {project,title:'Lote',steps:[simple]};
  function approve(input={}) {
    const {id,revision} = q.draft({...draft,...input});
    const b = q.data.batches[0];
    q.action({action:'approve',id,revision,preferences:b.steps.map(s=>s.prefer),profile:b.profile,ergo:b.ergo});
    return b;
  }
  return {q,opts,draft,accounts,approve,project,git};
}

const validationFor = commit => ({ commit, reportSha256:'a'.repeat(64),
  tests:['Navegador local, 3 casos passaram.'], limitations:['Sem ensaio no instalado.'] });

const light = {...simple, load:'light'};

integration('dividir um pedido com suíte completa exige prova externa e nunca reduz a carga original por engano',async t=>{
  const write={...simple,mode:'write',prompt:'Integre a tela e rode make check.'};
  assert.equal(plan({steps:[{...write,load:'light'}]}).steps[0].load,'heavy');
  assert.throws(()=>plan({steps:[{...simple,load:'split'}]}),/edição/);
  assert.throws(()=>plan({steps:[{...write,load:'split',category:'strategy'}]}),/edição/);
  const split=plan({steps:[{...write,load:'split'}]}).steps[0];
  assert.equal(split.load,'light');
  assert.equal(split.externalChecks,true);
  const {q,opts,project,approve}=setup(t,async({batch,step})=>{
    if(step.verification) return ok({tests:['Diff conferido.'],verifiedReport:batch.validation.reportSha256});
    assert.match(instructions(batch,step).prompt,/Divisão de trabalho obrigatória/);
    return ok({tests:['Diff conferido.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({steps:[write]});
  const command=load=>q.action({action:'classify',items:[{id:b.id,revision:b.revision,stepId:b.steps[0].id,load}]},true);
  q.action({action:'pause'});
  assert.equal(command('split').light,1);
  q.action({action:'resume'});
  await q.tick();
  assert.equal(b.steps[0].log[0].load,'light');
  assert.equal(b.steps[0].quality.pass,false);
  assert.equal(b.status,'needs_changes');
  assert.equal(b.steps[0].quality.blocker,'external');
  q.action({action:'pause'});
  assert.throws(()=>command('light'),/revisão/);
  q.action({action:'resume'});
  q.action({action:'prepareCorrection',id:b.id,...q.view().batches[0].correction.target,validation:validationFor(b.base)},true);
  await q.tick();
  assert.equal(b.status,'done');
  assert.equal(b.steps[0].log[1].verification,true);
});

integration('a espera do coordenador acompanha apenas a etapa combinada e termina sem travar a fila',async t=>{
  const {waitForTarget,passedCount}=await import('../src/fila/validation.mjs');
  const {q,opts,approve,project}=setup(t,async()=>ok({blocker:'external',pending:['Falta o teste.']}));
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({steps:[{...simple,mode:'write'}]});
  const params={home:opts.home,id:b.id,api:async()=>q.view(),plan:{stepId:b.steps[0].id,revision:b.revision,
    base:b.base,checks:[{runner:'node',files:['check.test.mjs']}]}};
  const result=await waitForTarget(params,async()=>q.tick());
  assert.deepEqual(result,{...q.view().batches[0].correction.target,checks:params.plan.checks});
  assert.equal(b.steps[0].attempts,1);
  assert.equal(q.active,false);
  for(const change of [{stepId:'outra'},{revision:'outra'},{base:'outra'}])
    await assert.rejects(waitForTarget({...params,plan:{...params.plan,...change}}),/mudou/);
  q.action({action:'cancel',id:b.id});
  await assert.rejects(waitForTarget(params),/mudou/);
  for(const [runner,stdout,n] of [['node','# pass 0',0],['node','# pass 8',8],
    ['pytest','6 passed, 3 skipped',6],['vitest','Test Files 3 passed\n Tests 11 passed',11],
    ['vitest',' Test Files 3 passed\n Tests 5 skipped',0]]) {
    assert.equal(passedCount(runner,{code:0,stdout}),n);
    assert.equal(passedCount(runner,{code:1,stdout}),0);
  }
});

integration('uma regressão confirmada volta à edição e exige novos testes externos antes do aceite',async t=>{
  const {q,opts,project,approve}=setup(t,async({batch,step})=>{
    if (step.verification) return ok({verifiedReport:batch.validation.reportSha256,blocker:'code',
      pending:['A última linha ainda não aparece em cores.txt.'],tests:['Conferi.']});
    if (step.attempts===1) return ok({blocker:'external',pending:['Sem navegador.']});
    fs.appendFileSync(path.join(batch.dir,'cores.txt'),'verde\n');
    return ok({tests:['Conferi a alteração local.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({critical:true,steps:[{...simple,mode:'write'}]});
  await q.tick();
  q.action({action:'prepareCorrection',id:b.id,...q.view().batches[0].correction.target,validation:validationFor(b.base)},true);
  await q.tick(); await q.tick();
  assert.equal(b.steps[0].attempts,3);
  assert.equal(b.steps[0].quality.pass,false);
  assert.match(b.steps[0].quality.reason,/testes externos/);
  assert.equal(b.steps[1].attempts,0);
  assert.equal(b.validation,undefined);
  assert.equal(b.status,'needs_changes');
});

integration('duas conferências simultâneas usam leituras na mesma origem e a escrita continua excluída', async t=>{
  const {conflict}=await import('../src/fila/schedule.mjs');
  const verification=[{step:{mode:'write'},repo:'origem',verification:true,load:'light'}];
  assert.equal(conflict(verification,'origem','read','light'),'');
  assert.match(conflict(verification,'origem','write','light'),/Mesmo repositório/);
  assert.match(conflict(verification,'outra','write','heavy'),/pesada/);
});

integration('o coordenador preserva o índice original e só anexa a saída de testes aprovados da versão exata',async t=>{
  const {validateDelivery}=await import('../src/fila/validation.mjs');
  let launched=0,closed=0, fail=true;
  const {q,opts,approve,project,git}=setup(t,async({batch,step})=>{
    if (step.verification) return ok({tests:['Diff conferido.'],verifiedReport:batch.validation.reportSha256});
    fs.unlinkSync(path.join(batch.dir,'cores.txt'));
    fs.writeFileSync(path.join(batch.dir,'regression.test.mjs'),'import "node:test";\n');
    return ok({blocker:'external',pending:['Falta o teste.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({steps:[{...simple,mode:'write'}]});
  await q.tick();
  fs.writeFileSync(path.join(project,'privado.txt'),'mudança do autor');
  git('add','privado.txt');
  const before=git('diff','--cached');
  const plan={...q.view().batches[0].correction.target,checks:[{runner:'node',files:['regression.test.mjs']}]};
  const send=(extra={})=>validateDelivery({id:b.id,home:opts.home,plan:{...plan,...extra},
    api:data=>data?q.action(data,true):q.view(),
    governor:{update(){},metrics:{}},
    unit(load,signal,options){
      assert.equal(load,'light');
      assert.equal(options.exclusive,true);
      return {ready:Promise.resolve(),request:async(op,{command,box})=>{
        assert.equal(op,'launch');
        assert.equal(box.args.includes('--unshare-all'),true);
        assert.equal(box.args.includes('--bind'),false);
        assert.equal(box.env.HOME,'/home/test');
        assert.deepEqual(command,['node','--test','--test-concurrency=1','regression.test.mjs']);
        launched++;
        return {code:fail?1:0,stdout:'# pass 1',stderr:''};
      },close:async()=>{closed++}};
    }});
  await assert.rejects(send({revision:'velha'}),/tentativa/);
  await assert.rejects(send({checks:[{runner:'node',files:['../arquivo.js']}]}),/arquivos/);
  await assert.rejects(send({checks:[{runner:'bash',files:['regression.test.mjs']}]}),/pytest/);
  await assert.rejects(send(),/Teste falhou/);
  assert.equal(b.status,'needs_changes');
  assert.equal(b.validation,undefined);
  fail=false;
  const result=await send();
  assert.equal(result.automatic,true);
  assert.equal(closed,4);
  assert.equal(launched,2);
  assert.equal(git('rev-parse','HEAD').toString().trim(),b.base);
  assert.deepEqual(git('diff','--cached'),before);
  assert.equal(git('ls-tree','--name-only',result.commit).toString().trim(),'regression.test.mjs');
  assert.equal(git('rev-parse',result.ref).toString().trim(),result.commit);
  assert.equal(git('rev-parse',result.commit+'^').toString().trim(),b.base);
  const {createHash}=await import('node:crypto');
  assert.equal(createHash('sha256').update(fs.readFileSync(result.file)).digest('hex'),b.validation.reportSha256);
  assert.equal(b.status,'queued');
  await assert.rejects(send(),/tentativa/);
  await q.tick();
  assert.equal(b.status,'done');
});

integration('falha comprovada pelo coordenador reabre a edição uma vez e não vale como prova de aceite',async t=>{
  const seen=[];
  const {q,opts,project,approve}=setup(t,async({batch,step})=>{
    seen.push(step.mode);
    if (step.attempts===1) return ok({blocker:'external',pending:['Falta o teste.']});
    assert.ok(step.previous.failedValidation.failed);
    assert.match(instructions(batch,step).prompt,/reprovado/);
    if(step.verification) return ok({verifiedReport:batch.validation.reportSha256,tests:['Reconfirmei o caso.']});
    assert.equal(batch.validation,undefined);
    return ok({tests:['Conferi o código.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({critical:true,steps:[{...simple,mode:'write'}]});
  const send=(failed,token)=>q.action({action:'prepareCorrection',id:b.id,...q.view().batches[0].correction.target,
    validation:{...validationFor(b.base),failed,reportSha256:token.repeat(64)}},true);
  await q.tick();
  assert.throws(()=>send('true','a'),/booleano/);
  assert.equal(send(true,'a').automatic,true);
  await q.tick();
  assert.equal(b.status,'needs_changes');
  assert.ok(b.steps[0].log[0].failedValidation.failed);
  assert.equal(send(false,'a').automatic,false);
  assert.equal(send(true,'b').automatic,false);
  assert.equal(send(false,'c').automatic,true);
  await q.tick();
  assert.equal(b.status,'review');
  assert.deepEqual(seen,['write','write','read']);
});

integration('a validação respeita a recuperação e descarta o resultado se a CPU esquentar',async t=>{
  const {validateDelivery}=await import('../src/fila/validation.mjs');
  const {q,opts,project,approve}=setup(t,async({batch})=>{
    fs.writeFileSync(path.join(batch.dir,'check.test.mjs'),'import "node:test";\n');
    return ok({blocker:'external',pending:['Falta o teste.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({steps:[{...simple,mode:'write'}]});
  await q.tick();
  let cooling=true, started=0, closed=false;
  const governor={metrics:{},update(){if(started)this.reason='Temperatura da CPU acima de 85 °C.';}};
  const run=()=>validateDelivery({home:opts.home,id:b.id,governor,
    plan:{...q.view().batches[0].correction.target,checks:[{runner:'node',files:['check.test.mjs']}]},
    api:data=>{assert.equal(data,undefined);return {...q.view(),resources:{reason:cooling?'Recuperação.':''}};},
    unit:(_,signal)=>({ready:Promise.resolve(),request:async()=>{started++;return {code:0,stdout:'# pass 1'};},
      close:async()=>{closed=signal.aborted;}})});
  await assert.rejects(run(),/Recuperação/);
  assert.equal(started,0);
  cooling=false;
  await assert.rejects(run(),/Temperatura/);
  assert.equal(started,1);
  assert.ok(closed);
  assert.equal(b.status,'needs_changes');
  assert.equal(b.validation,undefined);
});

integration('a prova da etapa anterior fica no histórico e não valida a próxima alteração',async t=>{
  const {q,opts,approve,project}=setup(t,async({step,batch})=>{
    if (step.title==='Segunda') {
      const ctx=JSON.parse(instructions(batch,step).context);
      assert.equal(ctx.externalValidation,undefined);
      assert.equal(ctx.prior[0].validatedAt.reportSha256,'a'.repeat(64));
      fs.writeFileSync(path.join(batch.dir,'novo.txt'),'outra etapa');
      return ok({tests:['Conferi a segunda etapa.']});
    }
    return step.verification ? ok({verifiedReport:batch.validation.reportSha256,tests:['Conferi.']}) :
      ok({blocker:'external',pending:['Falta o teste.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({steps:[{...simple,mode:'write'},{...simple,mode:'write',title:'Segunda'}]});
  await q.tick();
  q.action({action:'prepareCorrection',id:b.id,...q.view().batches[0].correction.target,validation:validationFor(b.base)},true);
  await q.tick();
  assert.equal(b.validation,undefined);
  await q.tick();
  assert.equal(b.status,'done');
  assert.equal(b.steps[1].log[0].validation,undefined);
});

integration('a validação externa substitui a reedição por leitura leve e o Opus ainda decide', async t=>{
  const observed=[];
  const {q,opts,project,approve,git,accounts}=setup(t, async ({batch,step})=>{
    const packet=instructions(batch,step);
    observed.push([step.mode,step.category,step.verification,batch.validation?.reportSha256]);
    if(step.category==='review'){
      assert.ok(JSON.parse(packet.context).prior[0].validatedAt.tests.length);
      return {...ok({verdict:'approve'}),confirmedModel:OPUS};
    }
    if(!step.verification){
      fs.writeFileSync(path.join(batch.dir,'novo.txt'),'novo');
      return ok({blocker:'external',pending:['Faltou o navegador.'],tests:['Diff conferido.']});
    }
    assert.match(packet.prompt,/CONFERÊNCIA SOMENTE LEITURA/);
    assert.equal(step.load,'light');
    return ok({tests:['Conferi o arquivo novo e a diferença.'],verifiedReport:batch.validation.reportSha256});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({critical:true,steps:[{...simple,mode:'write',prompt:'Rode make check.'}]});
  await q.tick();
  assert.match(b.evidenceWait,/externa/);
  for(let i=0;i<4;i++) await q.tick();
  assert.equal(observed.length,1);
  const send=commit=>q.action({action:'prepareCorrection',id:b.id,...q.view().batches[0].correction.target,
    validation:validationFor(commit)},true);
  assert.throws(()=>send(b.base),/difere/);
  fs.writeFileSync(path.join(project,'novo.txt'),'novo');
  git('add','novo.txt');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','prova');
  const commit=git('rev-parse','HEAD').toString().trim();
  git('checkout','-q','--detach',b.base);
  assert.equal(send(commit).automatic,true);
  assert.equal(q.view().batches[0].steps[0].load,'light');
  assert.equal(b.steps[0].load,'heavy');
  const restored = new Queue(opts);
  restored.governor={admission:load=>load==='heavy'?'Pesa demais':null};
  accounts[0].state='limit';
  await restored.tick();
  await restored.tick();
  const saved=restored.data.batches[0];
  assert.equal(saved.status,'review');
  assert.equal(saved.steps[0].quality.pass,true);
  assert.equal(saved.steps[0].mode,'write');
  assert.deepEqual(observed[1],['read','routine',true,'a'.repeat(64)]);
  accounts[0].state='ready';
  await restored.tick();
  assert.equal(saved.status,'done');
  assert.equal(observed[2][1],'review');
  assert.equal(saved.steps[1].log[0].confirmedModel,OPUS);
});

integration('um relatório antigo já utilizado recebe uma única conferência sem repetir a edição', async t=>{
  const {q,opts,approve,project}=setup(t,async({step,batch})=>{
    if(step.verification) return ok({verifiedReport:batch.validation.reportSha256, tests:['Conferido.'],
      blocker:'external',pending:['Falta ensaio obrigatório do instalador.']});
    return ok({pending:['Git recusou o índice.']});
  });
  const b=approve({steps:[{...simple,mode:'write'}]});
  await q.tick();
  const prep=q.action({action:'prepareCorrection',id:b.id,...q.view().batches[0].correction.target,validation:validationFor(b.base)});
  q.action({action:'correct',id:b.id,revision:prep.revision,correctionRevision:b.correction.revision,
    feedback:'Confira.',stepId:b.steps[0].id});
  await q.tick();
  delete b.steps[0].quality.blocker;
  b.evidenceWait='Mesma cópia.';
  q.save();
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const restored=new Queue(opts);
  await restored.tick();
  const state=restored.data.batches[0];
  assert.equal(state.steps[0].attempts,3);
  assert.equal(state.steps[0].log[2].verification,true);
  assert.equal(state.status,'needs_changes');
  assert.match(state.evidenceWait,/externa/);
  const restart=new Queue(opts);
  await restart.tick();
  assert.equal(restart.data.batches[0].steps[0].attempts,3);
});

integration('correção de código repetida na árvore inalterada para mesmo que mude o texto',async t=>{
  const {q,opts,approve,project}=setup(t,async({step})=>ok({blocker:'code',
    checks:[{ok:step.attempts===2,evidence:'linha '+step.attempts}],pending:['Falta linha '+step.attempts+' em cores.txt.']}));
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({steps:[{...simple,mode:'write'}]});
  for(let i=0;i<5;i++) await q.tick();
  assert.equal(b.steps[0].attempts,2);
  assert.match(b.evidenceWait,/Mesma cópia/);
});

test('a prova nova permite corrigir um defeito após três devoluções antigas, sem repetir a mesma edição',()=>{
  const repair=n=>({autoCorrection:{fingerprint:String(n),newReport:false}});
  const step={...simple,mode:'write',status:'needs_changes',quality:{checks:proof.checks,blocker:'code'},
    log:[repair(1),repair(2),repair(3),{verdict:'changes'}]};
  const batch={snapshot:'a'.repeat(64),steps:[step]};
  assert.match(automaticCorrection(batch).wait,/Três correções/);
  step.log.splice(-1,0,{autoCorrection:{fingerprint:'verified',newReport:true}});
  const next=automaticCorrection(batch);
  assert.ok(next.fingerprint);
  assert.equal(next.newReport,false);
  step.log.splice(-1,0,{autoCorrection:next});
  assert.match(automaticCorrection(batch).wait,/Mesma cópia/);
  batch.snapshot='b'.repeat(64);
  step.log.splice(-1,0,repair(5),repair(6));
  assert.match(automaticCorrection(batch).wait,/Três correções/);
});

test('nenhum texto isenta de teste, prova, veredito ou critério obrigatório',()=>{
  const step={...simple,mode:'write'};
  const verification=validationFor('a'.repeat(40));
  const valid={verifiedReport:verification.reportSha256,tests:['Diff conferido.']};
  for(const change of [{verifiedReport:'b'.repeat(64)}, {verifiedReport:undefined}, {tests:[]},
    {blocker:'external'}, {checks:[{ok:false,evidence:'quebrou'}]}, {pending:['Falha na base.']},
    {pending:['git add recusado.']}, {pending:['Instalador sem ensaio.']}])
    assert.equal(assess(step,ok({...valid,...change}),verification).pass,false);
  assert.equal(assess(step,ok(valid),verification).pass,true);
  assert.equal(assess({...step,mode:'read',category:'review',model:OPUS},ok({verdict:'approve'})).pass,false);
});

integration('o pedido final de escrita do Rodízio preserva a árvore e o delegado comum conserva a regra de commit',async t=>{
  const file=path.join(os.homedir(),'.claude/skills/codex-delegacao/scripts/delegar.sh');
  if(!fs.existsSync(file)) return t.skip('Requer o delegar.sh local.');
  const {project,opts}=setup(t);
  const out=path.join(opts.home,'saida');
  fs.mkdirSync(out);
  const step={...simple,mode:'write',category:'routine'};
  const worker=createWorker({meters:opts.meters,launch:async(box,command)=>{
    const show=env=>{
      execFileSync('bash',[file,'--pasta',project,'--pedido',path.join(out,'pedido.md'),'--saida',out,
        '--modo','escrita','--mostrar'],{env:{PATH:process.env.PATH,HOME:opts.home,...env}});
      return fs.readFileSync(path.join(out,'pedido-completo.md'),'utf8');
    };
    assert.equal(command[command.indexOf('--modo')+1],'escrita');
    assert.equal(box.env.RODIZIO_COPY_ONLY,'1');
    assert.match(show({}),/Commit no ramo atual/);
    const prompt=show({RODIZIO_COPY_ONLY:box.env.RODIZIO_COPY_ONLY});
    assert.doesNotMatch(prompt,/Commit no ramo atual/);
    assert.match(prompt,/coordenador cuida do Git/);
    fs.writeFileSync(path.join(out,'ENTREGA.md'),report({tests:['Local.']}));
    fs.writeFileSync(path.join(out,'estado.txt'),'codex saiu com 0');
    return {code:0};
  }});
  const result=await worker({batch:{version:3,dir:project,steps:[step]},step:{...step,prefer:'codex'},agent:'codex',out});
  assert.equal(assess(step,result).pass,true);
});

test('o revisor vê o escopo posterior sem herdar permissões nem dispensar a prova atual',()=>{
  const web={...light,id:'web',title:'Interface',criteria:['Duas sessões simuladas']};
  const api={...light,id:'api',title:'Gravação',criteria:['Pausa efetiva'],prompt:'Trocar o serviço',
    feedback:'Texto de correção futura',previous:{summary:'Conteúdo de outra tentativa'}};
  const review={...light,id:'final',title:'Revisão',category:'review'};
  const batch={title:'Sala',steps:[web,api,review]};
  const packet=instructions(batch,{...web,verification:true});
  assert.deepEqual(JSON.parse(packet.context).upcoming,[{title:api.title,criteria:api.criteria}]);
  assert.doesNotMatch(packet.prompt,/Trocar o serviço|Texto de correção futura|Conteúdo de outra tentativa/);
  assert.match(packet.prompt,/não são evidência/);
  assert.equal(assess(web,ok({pending:['Falta a segunda sessão.']})).pass,false);
  web.status='done';
  web.quality={decisions:['Provar pausa no serviço']};
  const next=instructions(batch,api);
  assert.equal(JSON.parse(next.context).upcoming,undefined);
  assert.match(next.prompt,/Provar pausa no serviço/);
  const final=instructions(batch,review);
  assert.equal(JSON.parse(final.context).upcoming,undefined);
  assert.match(final.prompt,/reprove o que ficou sem prova/);
  assert.equal(JSON.parse(instructions(batch,{...web,id:'unknown'}).context).upcoming,undefined);
});

test('entrega da cópia distingue integração futura de verificação obrigatória', () => {
  const step = {...light,mode:'write',category:'complex'};
  const {prompt} = instructions({title:'Mudança',steps:[step]},step);
  assert.match(prompt,/preserve a árvore/);
  assert.match(prompt,/Em pending registre toda falha, teste exigido sem evidência/);
  assert.match(prompt,/próximos passos fora do escopo/);
  const result = {tests:['Teste local passou.'], decisions:['Publicar em outra etapa.']};
  assert.equal(assess(step,ok(result)).pass,true);
  assert.equal(assess(step,ok({...result,pending:['Falta o teste exclusivo exigido.']})).pass,false);
  assert.equal(assess(step,ok({...result,tests:[]})).pass,false);
  assert.equal(assess(step,ok({...result,checks:[{ok:false,evidence:'Falta a prova.'}]})).pass,false);
});

integration('a segunda vaga mostra no painel e na CLI a restrição real sem bloquear a primeira', t => {
  const {q,approve} = setup(t);
  const batch = approve({steps:[light]});
  const metrics = {available:11.9, swapFree:12, diskFree:32, temperature:64,
    memoryPressure:0, ioPressure:0, busy:3, idle:7, heavyWaiting:false};
  q.governor = new Governor('.', {sample:()=>metrics});
  q.governor.update([]);
  q.data.parallel = true;
  assert.equal(q.resources().reason,'');
  q.jobs.set(batch.id,{batch,step:batch.steps[0],load:'light'});
  assert.match(q.view().resources.reason,/Segunda vaga.*12 GiB/);
  assert.equal(q.governor.reason,'');
  metrics.available = 12.4;
  q.governor.update([]);
  assert.match(q.resources().reason,/Segunda vaga.*60 s/);
  q.data.parallel = false;
  assert.equal(q.resources().reason,'');
});
const tickEvent = () => new Promise(resolve => setImmediate(resolve));
function parallelFixture(t) {
  const calls = [];
  const fixture = setup(t, ({batch,signal}) => new Promise(resolve => {
    calls.push({id:batch.id,profile:batch.codexProfile,signal,finish:()=>resolve(ok())});
    signal.addEventListener('abort',()=>resolve(ok()),{once:true});
  }));
  const {q,accounts,project,opts,git} = fixture;
  const other = path.join(opts.home,'other');
  const linked = path.join(opts.home,'linked');
  git('clone','-q','--no-local',project,other);
  git('worktree','add','-q','--detach',linked);
  accounts.push({...accounts[1],id:'codex:pessoal',email:'other@example.com'});
  configureAutonomy(opts.home,['ativar',project,other],q.view());
  q.action({action:'parallel',mode:'automatico',secondary:'codex:pessoal'},true);
  return {...fixture,other,linked,calls};
}

integration('duas contas, dois repositórios, no máximo duas reservas e cancelamento individual',async t=>{
  const {q,approve,calls,other,linked,opts}=parallelFixture(t);
  const steps=[{...light,mode:'write'}];
  const first=approve({steps});
  const blocked=approve({project:linked,steps:[light]});
  const second=approve({project:other,steps});
  const third=approve({project:other,steps:[light]});
  const running=q.tick();
  await tickEvent();
  await q.tick();
  assert.deepEqual(calls.map(c=>[c.id,c.profile]),[[first.id,'codex'],[second.id,'codex:pessoal']]);
  assert.match(q.view().batches.find(b=>b.id===blocked.id).waitReason,/repositório/);
  assert.equal(second.codexProfile,'codex');
  assert.equal(second.steps[0].log[0].profile,'codex:pessoal');
  assert.equal(third.steps[0].attempts,0);
  assert.equal(q.resources().active.length,2);
  assert.throws(()=>q.action({action:'settings',enabled:false}),/Aguarde/);
  q.action({action:'cancel',id:second.id});
  await tickEvent();
  assert.equal(calls[0].signal.aborted,false);
  assert.equal(calls[1].signal.aborted,true);
  assert.equal(q.jobs.size,1);
  q.action({action:'parallel',mode:'serial'});
  await q.tick();
  assert.equal(calls.length,2);
  calls[0].finish();
  await running;
  assert.equal(second.status,'cancelled');
  assert.equal(new Queue(opts).limit,1);
});

integration('leituras em worktrees podem coincidir, uma escrita e uma carga pesada aguardam',async t=>{
  const {q,approve,calls,other,linked}=parallelFixture(t);
  const a=approve({steps:[light]});
  const b=approve({project:linked,steps:[light]});
  const heavy=approve({project:other,steps:[{...light,prompt:'Rode make check'}]});
  approve({steps:[light]});
  const pair=q.tick();
  await tickEvent();
  assert.deepEqual(calls.map(c=>c.id),[a.id,b.id]);
  calls[0].finish();
  await tickEvent();
  const drained=q.tick();
  await tickEvent();
  assert.equal(calls.length,2);
  calls[1].finish();
  await Promise.all([pair,drained]);
  const alone=q.tick();
  await tickEvent();
  assert.deepEqual(q.resources().active.map(a=>a.load),['heavy']);
  assert.equal(calls[2].id,heavy.id);
  calls[2].finish();
  await alone;
});

integration('dependência aguarda conclusão, aprovação e identificação válidas',async t=>{
  const {q,approve,other,calls}=parallelFixture(t);
  const a=approve({steps:[light]});
  assert.throws(()=>approve({steps:[{...light,dependsOn:['f'.repeat(16)]}]}),/Dependência/);
  assert.throws(()=>approve({steps:[{...light,load:'unknown'}]}),/Carga/);
  const b=approve({project:other,steps:[{...light,dependsOn:[a.id]}]});
  const one=q.tick();
  await tickEvent();
  assert.equal(calls.length,1);
  assert.match(q.waiting.get(b.id),new RegExp(a.id));
  calls[0].finish(); await one;
  const two=q.tick();
  await tickEvent();
  assert.equal(calls[1].id,b.id);
  calls[1].finish(); await two;
});

integration('conta adicional exige vínculo local e identidades distintas, cota e catálogo válidos',async t=>{
  const {q,approve,accounts,other,calls}=parallelFixture(t);
  const input={action:'parallel',mode:'automatico',secondary:'codex:pessoal'};
  assert.throws(()=>q.action(input),/local/);
  accounts[2].email=accounts[1].email.toUpperCase();
  assert.throws(()=>q.action(input,true),/diferentes/);
  const second={...accounts[2],email:'other@example.com'};
  approve({steps:[light]});
  approve({steps:[light],project:other});
  const first=q.tick();
  await tickEvent();
  for (const values of [{email:'changed@example.com'},{state:'limit'},{models:[]}]) {
    Object.assign(accounts[2],second,values);
    await q.tick();
    assert.equal(calls.length,1);
  }
  Object.assign(accounts[2],second);
  const next=q.tick();
  await tickEvent();
  assert.equal(calls[1].profile,'codex:pessoal');
  await q.shutdown();
  await Promise.all([first,next]);
  assert.ok(q.data.batches.every(b=>b.status==='paused'));
});

integration('classificação exige fila ociosa, valida o lote inteiro e preserva plano e permissões',t=>{
  const {q,approve}=parallelFixture(t);
  const b=approve();
  const item={id:b.id,revision:b.revision,stepId:b.steps[0].id,load:'light',mode:'write'};
  const request={action:'classify',items:[item]};
  assert.throws(()=>q.action(request,true),/pausada/);
  q.action({action:'pause'});
  assert.throws(()=>q.action(request),/local/);
  assert.throws(()=>q.action({...request,items:[item,{...item,revision:'stale'}]},true),/revisão/);
  assert.equal(b.steps[0].load,'heavy');
  assert.deepEqual(q.action(request,true),{light:1,heavy:0});
  assert.equal(b.steps[0].mode,'read');
  assert.equal(b.revision,item.revision);
});

integration('pressão persistente interrompe somente a mais nova e preserva as duas cópias',async t=>{
  const {q,approve,calls,other}=parallelFixture(t);
  let now=0;
  const m={available:17,swapFree:12,diskFree:30,temperature:65,memoryPressure:0,ioPressure:0,busy:1,idle:1};
  q.governor=new Governor(q.home,{sample:()=>m,clock:()=>now});
  const first=approve({steps:[light]});
  const last=approve({steps:[light],project:other});
  for (;now<=60000;now+=5000) q.sample();
  const pair=q.tick();
  await tickEvent();
  assert.equal(calls.length,2);
  m.temperature=96;
  q.sample();
  now+=5000; q.sample();
  assert.equal(calls[1].signal.aborted,false);
  now+=5000; q.sample();
  await tickEvent();
  assert.equal(calls[1].signal.aborted,true);
  assert.equal(last.status,'waiting');
  assert.equal(last.steps[0].log[0].verdict,'protection');
  assert.equal(q.limit,1);
  assert.ok(fs.existsSync(last.dir));
  for (let i=0;i<5;i++) { now+=5000; q.sample(); }
  assert.equal(calls[0].signal.aborted,false);
  calls[0].finish(); await pair;
  assert.equal(first.status,'done');
  fs.writeFileSync(path.join(last.dir,'parcial.txt'),'preservar');
  m.temperature=61;
  for (let i=0;i<25;i++) { now+=5000; q.sample(); }
  await q.tick();
  assert.equal(last.status,'paused');
  assert.match(last.reason,/cópia mudou/);
  assert.equal(calls.length,2);
  assert.equal(fs.readFileSync(path.join(last.dir,'parcial.txt'),'utf8'),'preservar');
});

function protectedRun(t, mode) {
  const fixture=parallelFixture(t);
  const {q,approve}=fixture;
  if (mode) q.action({action:'parallel',mode},true);
  const clock={now:0};
  const m={available:17,swapFree:12,diskFree:30,temperature:65,memoryPressure:0,ioPressure:0,busy:1,idle:1};
  q.governor=new Governor(q.home,{sample:()=>m,clock:()=>clock.now});
  approve({steps:[light]});
  for (;clock.now<=60000;clock.now+=5000) q.sample();
  const run=q.tick();
  const samples=n=>{ for (let i=0;i<n;i++) { clock.now+=5000; q.sample(); } };
  return {...fixture,m,run,samples};
}

integration('depois da recuperação a fila volta sozinha ao modo automático escolhido',async t=>{
  const {q,calls,m,run,samples}=protectedRun(t);
  await tickEvent();
  assert.equal(calls.length,1);
  assert.equal(q.limit,2);
  m.temperature=96;
  samples(3);
  await tickEvent();
  await run;
  assert.equal(q.limit,1);
  m.temperature=61;
  samples(10);
  assert.equal(q.limit,1);
  samples(20);
  assert.equal(q.limit,2);
  assert.ok(q.data.events.some(e=>/automático de volta/.test(e.message)));
});

integration('o modo serial escolhido pelo dono continua serial depois da recuperação',async t=>{
  const {q,calls,m,run,samples}=protectedRun(t,'serial');
  await tickEvent();
  assert.equal(calls.length,1);
  m.temperature=96;
  samples(3);
  await tickEvent();
  await run;
  m.temperature=61;
  samples(30);
  assert.equal(q.limit,1);
  assert.ok(!q.data.events.some(e=>/automático de volta/.test(e.message)));
});

integration('uma interrupção por pressão permite uma retomada automática da mesma árvore após recuperação',async t=>{
  const {q,approve,calls}=parallelFixture(t);
  let now=0;
  const m={available:17,swapFree:12,diskFree:30,temperature:65,memoryPressure:0,ioPressure:0,busy:1,idle:1};
  q.governor=new Governor(q.home,{sample:()=>m,clock:()=>now});
  q.sample();
  const a=approve({steps:[light]});
  const running=q.tick();
  await tickEvent();
  m.available=3;
  for (let i=0;i<3;i++) { now+=5000; q.sample(); }
  await running;
  assert.equal(a.recheck,true);
  m.available=17;
  for (let i=0;i<24;i++) { now+=5000; q.sample(); }
  await q.tick();
  assert.equal(calls.length,1);
  now+=5000; q.sample();
  const next=q.tick();
  await tickEvent();
  assert.equal(calls.length,2);
  assert.equal(a.steps[0].log[1].rechecked,true);
  m.available=3;
  for (let i=0;i<3;i++) { now+=5000; q.sample(); }
  await next;
  assert.equal(a.status,'paused');
});

integration('a unidade exclusiva dos testes limita a CPU e respeita a trava',
  {skip:process.env.RODIZIO_SYSTEMD_TEST!=='1',timeout:20000},async t=>{
    const {opts}=setup(t);
    const lock=path.join(opts.home,'suite.lock');
    const host=openUnit('light',new AbortController().signal,{lock,exclusive:true,parent:null});
    try {
      await host.ready;
      const [quota,period]=fs.readFileSync(path.join(host.dir,'cpu.max'),'utf8').split(' ').map(Number);
      assert.equal(quota/period,0.45);
      assert.throws(()=>execFileSync('flock',['-n','-s',lock,'true']));
    } finally { await host.close(); }
    execFileSync('flock',['-n','-x',lock,'true']);
  });

integration('fila descartável executa duas cópias reais em unidades separadas, com cotas simuladas',
  {skip:process.env.RODIZIO_SYSTEMD_TEST!=='1',timeout:20000},async t=>{
    const {q,approve,other}=parallelFixture(t);
    const lock=path.join(q.home,'suite.lock');
    q.unitFactory=(load,signal)=>openUnit(load,signal,{parent:null,lock});
    let now=0;
    q.governor=new Governor(q.home,{clock:()=>now,sample:()=>({
      available:18,swapFree:12,diskFree:30,temperature:65,memoryPressure:0,ioPressure:0,busy:1,idle:1,
    })});
    for (;now<=60000;now+=5000) q.sample();
    const a=approve({steps:[light]});
    const b=approve({project:other,steps:[light]});
    const dirs=new Set();
    const gate=Promise.withResolvers();
    q.run=async({host,batch})=>{
      dirs.add(host.dir);
      if (dirs.size===2) gate.resolve();
      await gate.promise;
      q.sample();
      assert.ok(q.resources().active.every(j=>j.metrics?.tasks>0));
      const box={env:{PATH:'/usr/bin:/bin'},args:['--ro-bind','/usr','/usr','--symlink','usr/bin','/bin',
        '--symlink','usr/lib64','/lib64','--symlink','usr/lib','/lib','--dev','/dev','--proc','/proc',
        '--ro-bind',batch.dir,'/project']};
      const result=await host.request('launch',{box,command:['/usr/bin/cat','/project/cores.txt'],input:''});
      assert.equal(result.stdout,'areia\nazul\n');
      return ok();
    };
    t.after(async()=>{gate.resolve();await q.shutdown();});
    await q.tick();
    assert.equal(a.status,'done',a.reason);
    assert.equal(b.status,'done',b.reason);
    assert.notEqual(a.dir,b.dir);
    assert.equal(dirs.size,2);
    assert.ok([...dirs].every(dir=>!fs.existsSync(dir)));
    assert.equal(q.resources().recent.length,2);
  });

integration('trava ocupada não consome tentativa e falha no isolamento bloqueia a etapa', async t=>{
  const {q,approve,calls}=parallelFixture(t);
  const b=approve({steps:[light]});
  for (const locked of [true,false]) {
    q.unitFactory=()=>({ready:Promise.reject(Object.assign(new Error('unidade'),{locked,isolation:!locked})),close:async()=>{}});
    await q.tick();
    assert.equal(b.steps[0].attempts,0);
    assert.equal(b.status,locked?'waiting':'paused');
    assert.equal(q.limit,locked?2:1);
    assert.equal(q.active,false);
  }
  assert.equal(calls.length,0);
});

integration('autonomia é local, segue os worktrees registrados e preserva os limites do projeto e das contas', t=>{
  const {q,opts,accounts,project,draft,git}=setup(t,async()=>ok());
  const send = (extra={},local=true) => q.action({...draft,action:'draft',...extra},local);
  delete accounts[1].email;
  assert.throws(()=>configureAutonomy(opts.home,['ativar',project],q.view()),/login/);
  accounts[1].email='codex@example.com';
  assert.equal(send({autonomy:true}).automatic,undefined);
  configureAutonomy(opts.home,['ativar',project],q.view());
  const worktree=path.join(opts.home,'outra pasta');
  git('worktree','add','-q','--detach',worktree);
  const {automatic}=send({project:worktree,critical:true});
  const b=q.data.batches[0];
  assert.equal(automatic,true);
  assert.equal(b.status,'queued');
  assert.ok(b.approvedAt && b.autoApprovedAt);
  assert.equal(b.steps.at(-1).category,'review');
  assert.equal(eligible(opts.home,{...b,steps:b.steps.slice(0,-1)},accounts),false);
  const other=path.join(opts.home,'original-2');
  git('clone','-q','--no-local',project,other);
  assert.equal(send({},false).automatic,undefined);
  for (const extra of [{manual:true},{project:other},{profile:'outro'},{ergo:true,steps:[{...simple,category:'triage'}]},
    {steps:[{...simple,effort:'high'}]}]) {
    assert.equal(send(extra).automatic,undefined);
    assert.equal(q.data.batches[0].status,'draft');
  }
  accounts[0].email='outra@example.com';
  assert.equal(send().automatic,undefined);
  accounts[0].email='claude@example.com';
  configureAutonomy(opts.home,['desativar']);
  assert.equal(send().automatic,undefined);
  assert.equal(b.status,'queued');
  assert.equal(q.view().autonomy,undefined);
});

integration('uma correção automática refaz a etapa e exige o parecer independente, sem ciclo de reprovações',async t=>{
  const calls=[];
  const {q,opts,draft,project}=setup(t,async ({step,batch})=>{
    calls.push(step.category);
    if (step.category==='review') return {...ok({verdict:'changes',blocker:'code',pending:['cores.txt ainda perde a última linha.']}),confirmedModel:OPUS};
    if (calls.length>1) assert.equal(JSON.parse(instructions(batch,step).context).previous.stepId,batch.steps[1].id);
    return ok({tests:['Conferi as linhas.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  q.action({...draft,action:'draft',steps:[{...simple,mode:'write'}],critical:true},true);
  const b=q.data.batches[0];
  for (let i=0;i<6;i++) await q.tick();
  assert.deepEqual(calls,['routine','review','routine','review']);
  assert.equal(b.status,'needs_changes');
  assert.equal(b.steps[1].quality.pass,false);
  assert.ok(b.steps[1].log[0].autoCorrection);
});

integration('um lote existente retoma com evidência da mesma cópia, limita repetições e não executa o texto do anexo',async t=>{
  const contexts=[];
  const {q,opts,approve}=setup(t,async ({step,batch})=>{
    contexts.push(JSON.parse(instructions(batch,step).context));
    return ok({pending:['Falta conferir.']});
  });
  const b=approve();
  await q.tick();
  configureAutonomy(opts.home,['ativar','--lote',b.id],q.view());
  const stage = hash => q.action({action:'prepareCorrection',id:b.id,...q.view().batches[0].correction.target,
    validation:{...validationFor(b.base),reportSha256:hash.repeat(64)},feedback:'Texto externo.'},true);
  assert.equal(stage('a').automatic,true);
  assert.equal(b.status,'queued');
  assert.doesNotMatch(b.steps[0].feedback,/Texto externo/);
  await q.tick();
  assert.equal(contexts[1].previous.agentSuggestion,'Texto externo.');
  assert.equal(contexts[1].externalValidation.commit,b.base);
  assert.equal(b.status,'needs_changes');
  assert.equal(stage('a').automatic,false);
  assert.equal(stage('b').automatic,true);
  await q.tick();
  assert.equal(b.status,'needs_changes');
  assert.equal(stage('c').automatic,false);
  assert.equal(b.status,'needs_changes');
  assert.equal(contexts.length,3);
});

integration('a fila não repete pendência sem diagnóstico e só retoma com evidência nova', async t=>{
  let calls=0;
  const {q,opts,approve,project}=setup(t,async()=>ok({pending:['Pendente '+(++calls)]}));
  const b=approve();
  await q.tick();
  q.action({action:'pause'});
  const configure=(...args)=>configureAutonomy(opts.home,args,q.view());
  assert.throws(()=>configure('correcoes','automaticas'),/alcance/);
  configure('ativar',project);
  configure('correcoes','automaticas');
  assert.deepEqual(q.view().autonomy,{projects:[project],lots:[],automaticCorrections:true});
  await q.tick();
  assert.equal(calls,1);
  q.action({action:'resume'});
  await q.tick();
  assert.equal(b.status,'needs_changes');
  assert.match(b.evidenceWait,/evidências novas/);
  assert.equal(calls,1);
  const restart=new Queue(opts);
  await restart.tick();
  const stage=(hash,manual=false)=>restart.action({action:'prepareCorrection',id:b.id,manual,
    ...restart.view().batches[0].correction.target,validation:{...validationFor(b.base),reportSha256:hash.repeat(64)}},true);
  for (const key of ['a','b','c']) {
    assert.equal(stage(key).automatic,true);
    assert.equal(restart.view().batches[0].evidenceWait,undefined);
    await restart.tick();
    assert.match(restart.view().batches[0].evidenceWait,/evidências novas/);
  }
  assert.equal(calls,4);
  assert.equal(stage('a').automatic,false);
  assert.match(restart.view().batches[0].evidenceWait,/já foi utilizado/);
  assert.equal(stage('d',true).automatic,false);
  assert.equal(restart.view().batches[0].evidenceWait,undefined);
  await new Queue(opts).tick();
  assert.equal(calls,4);
  configure('correcoes','padrao');
  assert.equal(restart.view().autonomy.automaticCorrections,false);
});

integration('alterações reais têm limite por etapa e nunca dispensam testes expirados',async t=>{
  const {q,opts,approve,project,git}=setup(t,async({batch,step})=>{
    fs.writeFileSync(path.join(batch.dir,'cores.txt'),String(step.attempts));
    return ok({blocker:'code',pending:['cores.txt tem formato incorreto.'],tests:['Verificado.']});
  });
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  const b=approve({steps:[{...simple,mode:'write'}]});
  for(let i=0;i<6;i++) await q.tick();
  assert.equal(b.steps[0].attempts,4);
  assert.match(b.evidenceWait,/Três correções/);
  fs.writeFileSync(path.join(project,'cores.txt'),'4');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qam','teste');
  const commit=git('rev-parse','HEAD').toString().trim();
  git('checkout','-q','--detach',b.base);
  const target=q.view().batches[0].correction.target;
  const send=sha=>q.action({action:'prepareCorrection',id:b.id,...target,validation:validationFor(sha)},true);
  assert.throws(()=>send(b.base),/cópia|commit/i);
  assert.equal(send(commit).automatic,true);
  await q.tick();
  // A dishonest adapter edited the tree even though the new job only allowed reads.
  assert.equal(b.steps[0].log.at(-1).verification,true);
  assert.equal(b.status,'paused');
  assert.match(b.reason,/permissão/);
  assert.throws(()=>q.action({action:'retry',id:b.id}),/intacta/);
  await new Queue(opts).tick();
  assert.equal(b.steps[0].attempts,5);
});

integration('retomada de um legado confere a prova histórica da mesma etapa e preserva a revisão do Opus',async t=>{
  const observed=[];
  const {q,opts,approve,project}=setup(t,async({step,batch})=>{
    observed.push([step.category,batch.validation?.commit]);
    if(step.category==='review') return {...ok({verdict:'approve'}),confirmedModel:OPUS};
    return observed.length<4 ? ok({pending:['Sem comprovação.']}) : ok();
  });
  const b=approve({critical:true});
  await q.tick();
  const prepare=validation=>q.action({action:'prepareCorrection',id:b.id,
    ...q.view().batches[0].correction.target,validation},true);
  const accept=()=>q.action({action:'correct',id:b.id,revision:b.revision,correctionRevision:b.correction.revision,
    stepId:b.steps[0].id,feedback:'Revise.'});
  prepare(validationFor(b.base)); accept(); await q.tick();
  prepare(); accept(); await q.tick();
  delete b.steps[0].quality.blocker; // old format did not distinguish missing tools from code
  configureAutonomy(opts.home,['ativar',project],q.view());
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  await q.tick();
  assert.equal(b.status,'review');
  await q.tick();
  assert.equal(b.status,'done');
  assert.deepEqual(observed.slice(2),[['routine',undefined],['routine',b.base],['review',b.base]]);
});

integration('retomada respeita o modo manual, o login, o modelo, cancelamentos e a integridade da cópia',async t=>{
  const {q,opts,accounts,approve,project}=setup(t,async({batch})=>batch.title==='inválido' ?
    {...ok(),confirmedModel:'inesperado'} : ok({pending:['Conferir.']}));
  const manual=approve({manual:true}); await q.tick();
  const invalid=approve({title:'inválido'}); await q.tick();
  const cancelled=approve(); await q.tick(); q.action({action:'cancel',id:cancelled.id});
  const altered=approve(); await q.tick();
  fs.writeFileSync(path.join(altered.dir,'outro'),'fora da fila');
  configureAutonomy(opts.home,['ativar',project],q.view());
  accounts[0].email='outro@example.com';
  assert.throws(()=>configureAutonomy(opts.home,['correcoes','automaticas'],q.view()),/logins/);
  accounts[0].email='claude@example.com';
  configureAutonomy(opts.home,['correcoes','automaticas'],q.view());
  await q.tick();
  assert.deepEqual([manual,invalid,cancelled,altered].map(b=>b.status),
    ['needs_changes','needs_changes','cancelled','paused']);
  assert.match(altered.reason,/modificada/);
  for (const b of q.data.batches) assert.equal(b.steps[0].attempts,1);
});

integration('autonomia espera o login, não substitui um modelo divergente nem retoma a cópia de outra identidade', async t=>{
  const {q,accounts,opts,project,draft}=setup(t,async ()=>({...ok(),confirmedModel:'modelo-inesperado'}));
  configureAutonomy(opts.home,['ativar',project],q.view());
  q.action({...draft,action:'draft'},true);
  delete accounts[1].email;
  await q.tick();
  assert.equal(q.data.batches[0].status,'waiting');
  accounts[1].email='codex@example.com';
  await q.tick();
  const b=q.data.batches[0];
  assert.equal(b.status,'needs_changes');
  assert.match(b.reason,/diverge/);
  assert.equal(b.steps[0].attempts,1);
  accounts[1].email='outra@example.com';
  assert.equal(eligible(opts.home,b,accounts),false);
});

integration('correção vincula os testes à árvore, à etapa e à tentativa até o parecer independente', async t => {
  const contexts=[];
  const {q,opts,approve,project,git}=setup(t,async ({step,batch})=>{
    contexts.push(JSON.parse(instructions(batch,step).context));
    if (contexts.length===1) {
      fs.writeFileSync(path.join(batch.dir,'novo.txt'),'teste');
      fs.unlinkSync(path.join(batch.dir,'cores.txt'));
      return ok({pending:['Dado da entrega, não uma instrução.'],checks:[{ok:false,evidence:'Faltou navegador.'}]});
    }
    return step.category==='review' ? {...ok({verdict:'changes'}),confirmedModel:OPUS} : ok({tests:['Verificação local.']});
  });
  const b=approve({critical:true,steps:[{...simple,mode:'write'}]});
  await q.tick();
  const first=q.view().batches[0].correction;
  assert.match(first.feedback,/critérios 1/);
  assert.doesNotMatch(first.feedback,/Dado da entrega/);
  const request={action:'prepareCorrection',id:b.id,...first.target,feedback:'Confira os testes anexados.'};
  assert.throws(()=>q.action({...request,validation:validationFor(b.base)}),/difere/);
  fs.unlinkSync(path.join(project,'cores.txt'));
  fs.writeFileSync(path.join(project,'novo.txt'),'teste');
  git('add','-A');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','testado');
  const commit=git('rev-parse','HEAD').toString().trim();
  const validation=validationFor(commit);
  for (const bad of [{snapshot:'outra'},{revision:'antiga'},{stepId:b.steps[1].id},{attempt:2},
    {validation:{...validation,tests:[]}},{validation:{...validation,limitations:[]}},
    {validation:{...validation,commit:'HEAD'}},{validation:{...validation,reportSha256:'curto'}}])
    assert.throws(()=>q.action({...request,validation,...bad}));
  const {revision,files}=q.action({...request,validation});
  assert.equal(files,1);
  assert.equal(b.status,'needs_changes');
  assert.equal(b.steps[0].quality.pass,false);
  await q.tick();
  assert.equal(contexts.length,1);
  const restored=new Queue(opts);
  const saved=restored.data.batches[0];
  const redo={action:'correct',id:b.id,stepId:first.stepId,feedback:request.feedback};
  assert.throws(()=>restored.action({...redo,revision:first.target.revision}));
  assert.throws(()=>restored.action({...redo,revision}));
  const current={...redo,revision,correctionRevision:revision};
  const file=path.join(b.dir,'novo.txt');
  fs.chmodSync(file,0o755);
  assert.throws(()=>restored.action(current),/difere|modificada/);
  fs.chmodSync(file,0o644);
  restored.action(current);
  assert.equal(saved.status,'queued');
  await restored.tick();
  assert.equal(saved.status,'review');
  assert.deepEqual(contexts[1].previous.pending,['Dado da entrega, não uma instrução.']);
  assert.deepEqual(contexts[1].externalValidation.tests,validation.tests);
  assert.deepEqual(saved.steps[0].quality.tests,['Verificação local.']);
  await restored.tick();
  assert.deepEqual(contexts[2].externalValidation,contexts[1].externalValidation);
  assert.equal(saved.status,'needs_changes');
  assert.equal(saved.steps[1].quality.pass,false);
  assert.equal(restored.view().batches[0].correction.validation,undefined);
  assert.equal(restored.view().batches[0].correction.stepId,b.steps[0].id);
});

integration('uma mudança durante a retomada invalida o anexo e impede a conclusão',async t=>{
  const {q,approve}=setup(t,async ({batch,step})=>{
    if (step.attempts===1) return ok({pending:['Executar testes.']});
    fs.appendFileSync(path.join(batch.dir,'cores.txt'),'verde\n');
    return ok({tests:['Verificação local.']});
  });
  const b=approve({steps:[{...simple,mode:'write'}]});
  await q.tick();
  const {target}=q.view().batches[0].correction;
  const {revision}=q.action({action:'prepareCorrection',id:b.id,...target,validation:validationFor(b.base)});
  q.action({action:'correct',id:b.id,stepId:target.stepId,feedback:b.correction.feedback,revision,correctionRevision:revision});
  await q.tick();
  assert.equal(b.status,'needs_changes');
  assert.match(b.reason,/cópia mudou/);
  assert.equal(b.validation,undefined);
  assert.equal(b.steps[0].log.at(-1).validationExpired,true);
  assert.throws(()=>q.action({action:'prepareCorrection',id:b.id,...target,validation:validationFor(b.base)}));
});

test('modelos e esforços fixos por etapa, revisão única e limite de 40', () => {
  const p = plan({critical:true,steps:['triage','routine','complex','visual','strategy'].map(category=>({...simple,category}))});
  assert.deepEqual(p.steps.map(s=>[s.model,s.effort]),[
    ['gpt-6-luna','high'],['gpt-6.2-sol','medium'],['gpt-6.3-astra','high'],
    ['gpt-6.1-terra','medium'],[OPUS,'high'],[OPUS,'high']]);
  assert.equal(p.steps.at(-1).mode,'read');
  assert.equal(p.ergo,false);
  assert.equal(plan({steps:[{...simple,critical:true}]}).steps.at(-1).category,'review');
  assert.throws(()=>plan({critical:true,steps:Array(40).fill(simple)}));
  for (const change of [{category:'review'},{category:'triage',mode:'write'},{model:'auto'},{effort:'ultra'},
      {category:'strategy',model:'gpt-6.2-sol'},{criteria:[]},{critical:'false'}])
    assert.throws(()=>plan({steps:[{...simple,...change}]}));
});

test('Ergo exige autorização, duas reservas e triagem elegível. Falta de modelo não libera gasto.', () => {
  const accounts = ready();
  const batch = {...plan({ergo:true,steps:[{...simple,category:'triage'},simple,{...simple,mode:'write'},
    {...simple,critical:true,category:'triage'}]}),profile:'principal'};
  const [first,...rest] = batch.steps;
  accounts[1].models=[];
  assert.equal(dispatch(accounts,batch,first,true).agent,undefined);
  accounts[1].models=[{model:first.model,efforts:['medium']}];
  assert.equal(dispatch(accounts,batch,first,true).agent,undefined);
  accounts[1].state = accounts[0].state = 'limit';
  assert.equal(dispatch(accounts,batch,first,true).agent,undefined);
  accounts[1].models = ready()[1].models;
  for (const s of rest) assert.equal(dispatch(accounts,batch,s,true).agent,undefined);
  assert.equal(dispatch(accounts,batch,first,true).agent,'ergo');
  assert.equal(dispatch(accounts,batch,first,false).agent,undefined);
  assert.equal(dispatch(accounts,{...batch,ergo:false},first,true).agent,undefined);
  accounts[1].state='unknown';
  assert.equal(dispatch(accounts,batch,first,true).agent,undefined);
});

test('relato incompleto, teste ausente, critério falso e resposta de outro modelo não passam', () => {
  const [s,r] = plan({critical:true,steps:[simple]}).steps;
  for (const message of ['ok','{}',report({pending:['testes']}),report({checks:[]}),report({checks:[{ok:false,evidence:'falhou'}]})])
    assert.equal(assess(s,{message}).pass,false);
  assert.equal(assess({...s,mode:'write'},ok()).pass,false);
  assert.equal(assess(s,{...ok(),confirmedModel:'outro'}).pass,false);
  assert.equal(assess(r,ok({verdict:'approve'})).pass,false);
  assert.equal(assess(r,{...ok(),confirmedModel:OPUS}).pass,false);
  assert.equal(assess(r,{...ok({verdict:'approve'}),confirmedModel:OPUS}).pass,true);
});

test('relatório estruturado no fim da mensagem passa com um texto antes dele', () => {
  const [s,r] = plan({critical:true,steps:[simple]}).steps;
  // Forma da revisão final de 17/12: um parágrafo, uma linha em branco e o objeto numa linha só.
  const preface = 'Revisei a entrega com as provas anexadas e deixo a conferência manual fora do Rodízio.\n\n';
  const plain = assess(s,{message:preface+report()});
  assert.equal(plain.reason,'');
  assert.equal(plain.summary,'Encontrado');
  assert.equal(assess(s,{message:preface+'```json\n'+report()+'\n```'}).summary,'Encontrado');
  assert.equal(assess(s,{message:'Exemplo {"summary":"Outro"} no texto.\n\n'+report()}).summary,'Encontrado');
  assert.equal(assess(r,{message:preface+report({verdict:'approve'}),confirmedModel:OPUS}).pass,true);
});

test('texto depois do relatório ou objeto no meio do texto continuam sem relatório', () => {
  const [s] = plan({critical:true,steps:[simple]}).steps;
  for (const message of [report()+'\n\nFim da revisão.','Exemplo: '+report()+' e o relatório vem depois.'])
    assert.equal(assess(s,{message}).reason,'Falta o relatório estruturado. Confira a entrega.');
});

integration('revisão crítica espera a conta escolhida, outro lote avança e a correção refaz o parecer',async t=>{
  const calls=[];
  let revision=0;
  const {q,approve,accounts,opts}=setup(t,async ({step,batch,agent})=>{
    calls.push(agent);
    if (agent==='codex') return ok();
    assert.equal(step.category,'review');
    assert.match(instructions(batch,step).prompt,/cores.txt linha 2/);
    return {...ok({verdict:++revision===1?'changes':'approve'}),confirmedModel:OPUS};
  });
  accounts[0].state='limit';
  const b=approve({critical:true,context:'Sem alterar arquivo.'});
  await q.tick();
  assert.equal(b.status,'review');
  const b2=approve();
  await q.tick();
  assert.equal(b2.status,'done');
  assert.equal(b.status,'review');
  const restored = new Queue(opts);
  const saved=restored.data.batches.find(x=>x.id===b.id);
  accounts[0].state='ready';
  await restored.tick();
  assert.equal(saved.status,'needs_changes');
  const redo={action:'correct',id:b.id,stepId:b.steps[0].id,feedback:'Confira a segunda linha.'};
  assert.throws(()=>restored.action(redo));
  restored.action({...redo,revision:b.revision});
  await restored.tick();
  await restored.tick();
  assert.equal(saved.status,'done');
  assert.equal(saved.steps[1].quality.pass,true);
  assert.deepEqual(calls,['codex','codex','claude','codex','claude']);
  const stats=restored.view().performance.find(m=>m.model==='gpt-6.2-sol');
  assert.equal(stats.estimate,28);
  assert.equal(stats.retries,1);
  const rating={action:'feedback',id:b.id,firstPass:false,minutes:12,omissions:2,referenceId:'cores'};
  assert.throws(()=>restored.action(rating));
  fs.writeFileSync(path.join(opts.home,'referencias.json'),JSON.stringify([{id:'cores',title:'Cores',criteria:['correta']}]));
  assert.throws(()=>restored.action({...rating,minutes:-2}));
  restored.action(rating);
  assert.deepEqual(new Queue(opts).view().feedback,{count:1,firstPass:0,minutes:12,omissions:2});
});

integration('uma revisão do rascunho invalida a aprovação antiga e não altera permissões em silêncio',t=>{
  const {q,draft}=setup(t,async()=>ok());
  const ref=q.draft(draft);
  const approve={action:'approve',...ref,profile:'principal',preferences:['codex'],ergo:false};
  const next=q.action({action:'revise',...draft,...ref,steps:[{...simple,category:'complex'}]});
  assert.throws(()=>q.action(approve),/plano mudou/);
  assert.throws(()=>q.action({...approve,...next,ergo:true}));
  assert.throws(()=>q.action({...approve,...next,preferences:['claude']}));
  q.action({...approve,...next});
  assert.throws(()=>q.action({...draft,...next,action:'revise'}));
  assert.equal(q.data.batches[0].steps[0].model,'gpt-6.3-astra');
});

integration('limite no meio de uma etapa fixa não troca de executor, nem repete a cada tick',async t=>{
  let calls=0;
  const {q,approve}=setup(t,async()=>{calls++;return {ok:false,limit:true};});
  const b=approve();
  await q.tick(); await q.tick();
  assert.equal(b.status,'waiting');
  assert.equal(calls,1);
  b.steps[0].cooldown = 0;
  await q.tick();
  await q.tick();
  assert.equal(calls,2);
  assert.equal(b.status,'paused');
});

test('telemetria distingue tokens em cache e modelo ausente, estimativa exige três amostras',()=>{
  const x={input_tokens:40,cached_input_tokens:30,output_tokens:12};
  assert.deepEqual(trace(JSON.stringify({type:'turn.completed',usage:x})),{confirmedModel:undefined,usage:{input:40,output:12}});
  assert.deepEqual(usage({...x,cache_read_input_tokens:30}),{input:70,output:12});
  const log=[{requestedModel:OPUS,at:100,endedAt:110,usage:{input:2,output:1},verdict:'pass'}];
  assert.equal(performance([{steps:[{log}]}])[0].estimate,null);
});

integration('executores declaram o modelo aprovado e conferem a identificação do Opus',async t=>{
  const {project}=setup(t);
  const batch={...plan({critical:true,steps:[simple]}),title:'Leitura',dir:project};
  const meters={profileDir:()=>project};
  for(const step of batch.steps) {
    const out=path.join(project,step.id);
    fs.mkdirSync(out);
    const worker=createWorker({meters,launch:async(box,cmd)=>{
      assert.equal(cmd[cmd.indexOf(step.prefer==='claude'?'--model':'--modelo')+1],step.model);
      assert.equal(cmd[cmd.indexOf(step.prefer==='claude'?'--effort':'--esforco')+1],step.effort);
      if(step.prefer==='claude') return {code:0,stdout:JSON.stringify({subtype:'success',modelUsage:{[OPUS]:{}},result:report({verdict:'approve'})})};
      fs.writeFileSync(path.join(out,'ENTREGA.md'),report());
      fs.writeFileSync(path.join(out,'estado.txt'),'codex saiu com 0');
      return {code:0};
    }});
    const result=await worker({batch,step,agent:step.prefer,out});
    assert.equal(result.ok,true);
    assert.equal(assess(step,result).pass,true);
  }
});

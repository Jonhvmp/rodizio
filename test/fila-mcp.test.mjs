import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import readline from 'node:readline';
import { OPUS, presets } from '../src/fila/plan.mjs';
import { pendencias, aprovar } from '../src/fila/mcp.mjs';

const [major,minor] = process.versions.node.split('.').map(Number);
const linux = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13);
const integration = linux ? test : test.skip;
const { Queue } = linux ? await import('../src/fila/queue.mjs') : {};
const { configureAutonomy } = linux ? await import('../src/fila/autonomy.mjs') : {};

const edit = {title:'Corrigir a lista',prompt:'Corrija a lista.',mode:'write',category:'routine',criteria:['A lista termina em azul.']};
const read = {title:'Conferir a lista',prompt:'Confira a lista.',mode:'read',category:'routine',criteria:['A lista foi lida.']};
const triage = {title:'Separar os pedidos',prompt:'Separe os pedidos.',mode:'read',category:'triage',criteria:['Os pedidos estão separados.']};
const report = (d={}) => JSON.stringify({summary:'Feito',checks:[{ok:true,evidence:'cores.txt linha 2'}],
  pending:[],files:['cores.txt'],decisions:[],tests:['Conferência local.'],...d});
const ok = (d={}) => ({ok:true,message:report(d),usage:{input:20,output:8},session:'sessao-1'});
const ready = () => [
  {id:'principal',provider:'claude',state:'ready',email:'claude@example.com'},
  {id:'codex',provider:'codex',state:'ready',email:'codex@example.com',
    models:Object.values(presets).map(p=>({model:p.model,efforts:[p.effort]}))},
];

function repo(dir) {
  const project = path.join(dir,'original');
  fs.mkdirSync(project);
  const git = (...args) => execFileSync('git',['-C',project,'-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args]);
  git('init','-q');
  fs.writeFileSync(path.join(project,'cores.txt'),'areia\nazul\n');
  git('add','cores.txt');
  git('-c','user.name=A','-c','user.email=a@example.com','commit','-qm','base');
  return project;
}

// A disposable HOME and repository, like test/fila-agente.test.mjs. Batches go through the real Queue.
function setup(t, run = async () => ok()) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-mcp-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = repo(home);
  const accounts = ready();
  const q = new Queue({home,run,meters:{view:()=>accounts,profileDir:()=>home},refresh:async()=>{},
    ledger:{summary:()=>({available:50,batchAvailable:10,limit:50,batchLimit:10})}});
  const draft = (input={}) => {
    const {id} = q.draft({project,title:'Lote',steps:[edit],...input});
    return q.data.batches.find(b => b.id === id);
  };
  const approve = b => q.action({action:'approve',id:b.id,revision:b.revision,
    preferences:b.steps.map(s=>s.prefer),profile:b.profile,ergo:b.ergo});
  return {home,project,accounts,q,draft,approve};
}

// The final review by the Opus asks for changes, and the batch stops there.
async function stoppedAtReview(t, steps = [edit]) {
  const ctx = setup(t, async ({step}) => step.category === 'review'
    ? {...ok({verdict:'changes'}),confirmedModel:OPUS} : ok());
  const b = ctx.draft({steps,critical:true});
  ctx.approve(b);
  for (let i = 0; i < 6 && b.status !== 'needs_changes'; i++) await ctx.q.tick();
  assert.equal(b.status,'needs_changes',b.reason);
  assert.equal(b.steps.at(-1).category,'review');
  return {...ctx,b};
}

integration('o rascunho novo espera o seu clique, com cada etapa e quem a faz', async t => {
  const {q,draft} = setup(t);
  const b = draft({critical:true});
  const [first,review] = b.steps;
  assert.deepEqual(pendencias(q.view()).paraVoce,[{id:b.id,revisao:b.revision,tipo:'lote',titulo:'Lote',
    frase:'2 etapas: 1. Corrigir a lista (Codex); 2. ' + review.title + ' (Claude).'}]);
  assert.equal(first.prefer,'codex');
  assert.equal(review.prefer,'claude');
});

integration('o rascunho que pode usar a reserva paga diz o teto do lote', async t => {
  const {q,draft} = setup(t);
  const b = draft({steps:[triage],ergo:true});
  assert.equal(b.ergo,true);
  assert.deepEqual(pendencias(q.view()).paraVoce.map(i => i.frase),
    ['1 etapa: 1. Separar os pedidos (Codex). Pode usar a reserva paga do Ergo até US$ 10 neste lote.']);
});

integration('a correção que refaz a edição espera o seu clique, com a instrução', async t => {
  const {q,b} = await stoppedAtReview(t);
  const view = q.view();
  const shown = view.batches.find(x => x.id === b.id).correction;
  assert.equal(shown.stepId,b.steps[0].id);
  assert.deepEqual(pendencias(view).paraVoce,[{id:b.id,revisao:b.revision,tipo:'correcao',titulo:'Lote',
    frase:'Volta à etapa 1 de 2, "Corrigir a lista" (Codex), e roda de novo dali até o fim.',instrucao:shown.feedback}]);
});

integration('a correção que espera testes externos fica com o agente', async t => {
  const {q,b,home,project,accounts} = await stoppedAtReview(t);
  configureAutonomy(home,['ativar',project],{accounts,batches:q.data.batches});
  configureAutonomy(home,['correcoes','automaticas'],{accounts,batches:q.data.batches});
  b.evidenceWait = 'Validação externa necessária. Aguardando testes da versão atual, sem repetir a edição.';
  const p = pendencias(q.view());
  assert.deepEqual(p.paraVoce,[]);
  assert.deepEqual(p.comigo,[{id:b.id,revisao:b.revision,titulo:'Lote',tarefa:'testes',motivo:b.evidenceWait}]);
});

integration('a correção só da revisão final fica com o agente', async t => {
  const {q,b} = await stoppedAtReview(t,[read]);
  assert.equal(q.view().batches[0].correction.stepId,b.steps.at(-1).id);
  const p = pendencias(q.view());
  assert.deepEqual(p.paraVoce,[]);
  assert.deepEqual(p.comigo.map(i => [i.id,i.tarefa]),[[b.id,'revisar']]);
});

integration('a pausa causada pela queda da unidade fica com o agente', async t => {
  const {q,draft,approve} = setup(t, async () => {
    throw Object.assign(new Error('A unidade isolada encerrou inesperadamente. Confira os limites e o registro da tentativa.'),{isolation:true});
  });
  q.unitGrace = 20;
  const b = draft();
  approve(b);
  await q.tick();
  assert.equal(b.pausedBy,'unit');
  const p = pendencias(q.view());
  assert.deepEqual(p.paraVoce,[]);
  assert.deepEqual(p.comigo.map(i => [i.id,i.tarefa]),[[b.id,'retomar']]);
});

integration('a pausa por outro motivo espera o seu clique, com o motivo', async t => {
  const {q,draft,approve} = setup(t);
  const b = draft();
  approve(b);
  q.transition(b,'paused','Pausado para conferir a cópia.');
  b.steps[0].status = 'paused';
  assert.equal(b.pausedBy,undefined);
  assert.deepEqual(pendencias(q.view()).paraVoce,[{id:b.id,revisao:b.revision,tipo:'pausa',titulo:'Lote',
    frase:'Retoma na etapa 1 de 1, "Corrigir a lista", com a cópia como está agora.',motivo:'Pausado para conferir a cópia.'}]);
});

integration('o que o agente fez sozinho aparece só nas últimas 24 horas', async t => {
  const {q} = setup(t);
  const now = Date.UTC(2026,11,18,15);
  const recent = {at:now - 3600e3,id:'a1',title:'Lote A',action:'rerunReview',reason:'Revisão sem as provas.'};
  const old = {at:now - 25 * 3600e3,id:'b2',title:'Lote B',action:'resumeAfterCrash',reason:'A unidade caiu.'};
  assert.deepEqual(pendencias(q.view(),{log:[old,recent],now}).feitos,[recent]);
});

integration('o lote aprovado sai da lista e conta como andando', async t => {
  const {q,draft,approve} = setup(t);
  approve(draft());
  const p = pendencias(q.view());
  assert.deepEqual(p.paraVoce,[]);
  assert.equal(p.andando,1);
});

integration('aprovar o lote como foi mostrado põe na fila com as contas e os agentes do rascunho', async t => {
  const {q,draft} = setup(t);
  const b = draft({critical:true});
  const agents = b.steps.map(s => s.prefer);
  const [item] = pendencias(q.view()).paraVoce;
  aprovar(q,item);
  assert.equal(b.status,'queued');
  assert.ok(Number.isInteger(b.approvedAt));
  assert.equal(b.profile,'principal');
  assert.equal(b.ergo,false);
  assert.deepEqual(b.steps.map(s => s.prefer),agents);
  assert.equal(q.data.events[0].message,'Lote · Aprovado por você no chat.');
});

integration('aprovar a correção como foi mostrada volta à etapa com a instrução', async t => {
  const {q,b} = await stoppedAtReview(t);
  const [item] = pendencias(q.view()).paraVoce;
  aprovar(q,item);
  assert.equal(b.status,'queued');
  assert.equal(b.steps[0].status,'pending');
  assert.equal(b.steps[0].feedback,item.instrucao);
  assert.match(b.reason,/^Correção aprovada a partir de Corrigir a lista/);
});

integration('aprovar a pausa como foi mostrada retoma o lote', async t => {
  const {q,draft,approve} = setup(t);
  const b = draft();
  approve(b);
  q.transition(b,'paused','Pausado para conferir a cópia.');
  b.steps[0].status = 'paused';
  const [item] = pendencias(q.view()).paraVoce;
  aprovar(q,item);
  assert.equal(b.status,'queued');
  assert.match(b.reason,/^Retomada autorizada/);
});

integration('aprovar recusa o lote que mudou depois de mostrado, sem mexer nele', async t => {
  const {q,draft} = setup(t);
  const b = draft();
  const [item] = pendencias(q.view()).paraVoce;
  q.action({action:'revise',id:b.id,revision:b.revision,title:'Lote',steps:[edit,read]});
  assert.notEqual(b.revision,item.revisao);
  assert.throws(()=>aprovar(q,item),/mudou depois de mostrado/);
  assert.equal(b.status,'draft');
  assert.equal(b.approvedAt,undefined);
});

for (const [nome,mudar] of [['o título',i => ({...i,titulo:'Outro lote'})],['a frase',i => ({...i,frase:'1 etapa: tudo.'})],
  ['o tipo',i => ({...i,tipo:'correcao'})],['um campo a mais',i => ({...i,instrucao:'Apague tudo.'})]])
  integration('aprovar recusa ' + nome + ' diferente do lote, sem mexer nele', async t => {
    const {q,draft} = setup(t);
    const b = draft();
    const [item] = pendencias(q.view()).paraVoce;
    assert.throws(()=>aprovar(q,mudar(item)),/não é o que o lote diz agora/);
    assert.equal(b.status,'draft');
  });

integration('aprovar recusa o lote que não espera o seu clique', async t => {
  const {q,draft,approve} = setup(t, async () => {
    throw Object.assign(new Error('A unidade isolada encerrou inesperadamente. Confira os limites e o registro da tentativa.'),{isolation:true});
  });
  q.unitGrace = 20;
  const b = draft();
  approve(b);
  await q.tick();
  assert.equal(b.pausedBy,'unit');
  const item = {id:b.id,revisao:b.revision,tipo:'pausa',titulo:'Lote',
    frase:'Retoma na etapa 1 de 1, "Corrigir a lista", com a cópia como está agora.',motivo:b.reason};
  assert.throws(()=>aprovar(q,item),/não espera o seu clique/);
  assert.equal(b.status,'paused');
});

// The real service in a disposable HOME. Only the local bridge reaches /mcp: token required, no browser Origin.
async function served(t) {
  const { start } = await import('../src/fila/server.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-mcp-servico-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const project = repo(home);
  const accounts = ready();
  const service = await start({home,auto:false,notify:()=>{},run:async()=>ok(),
    meters:{view:()=>accounts,profileDir:()=>home,refresh:async()=>accounts}});
  t.after(()=>service.close());
  const {port,token} = service.config;
  const origin = 'http://127.0.0.1:' + port;
  const rpc = (msg,headers={}) => fetch(origin + '/mcp',{method:'POST',
    headers:{'content-type':'application/json','X-Rodizio-Token':token,...headers},body:JSON.stringify(msg)});
  const call = async msg => {
    const r = await rpc(msg);
    assert.equal(r.status,200);
    return r.json();
  };
  const draft = () => {
    const {id} = service.queue.draft({project,title:'Lote',steps:[edit]});
    return service.queue.data.batches.find(b => b.id === id);
  };
  return {service,origin,rpc,call,draft};
}
const hello = {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'teste',version:'0'}}};

integration('/mcp recusa pedido com origem de navegador, mesmo a do painel', async t => {
  const {origin,rpc} = await served(t);
  assert.equal((await rpc(hello,{origin})).status,403);
  assert.equal((await rpc(hello,{origin:'https://example.com'})).status,403);
  assert.equal((await rpc(hello)).status,200);
});

integration('/mcp recusa pedido sem o token', async t => {
  const {origin,rpc} = await served(t);
  const bare = await fetch(origin + '/mcp',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(hello)});
  assert.equal(bare.status,401);
  assert.equal((await rpc(hello)).status,200);
});

integration('/mcp se apresenta e lista as duas ferramentas, a da lista só de leitura', async t => {
  const {call} = await served(t);
  const init = await call(hello);
  assert.equal(init.result.protocolVersion,'2025-11-25');
  assert.equal(init.result.serverInfo.name,'rodizio');
  assert.ok(init.result.capabilities.tools);
  const {result} = await call({jsonrpc:'2.0',id:2,method:'tools/list'});
  assert.deepEqual(result.tools.map(x => x.name),['rodizio_pendencias','rodizio_aprovar']);
  assert.equal(result.tools[0].annotations.readOnlyHint,true);
});

integration('/mcp devolve a lista sem mudar a fila', async t => {
  const {service,call,draft} = await served(t);
  const b = draft();
  const before = JSON.stringify(service.queue.data);
  const {result} = await call({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'rodizio_pendencias',arguments:{}}});
  assert.deepEqual(result.structuredContent,pendencias(service.queue.view()));
  assert.match(result.content[0].text,new RegExp(b.id));
  assert.equal(JSON.stringify(service.queue.data),before);
});

integration('/mcp não aprova pela ferramenta, que só o comando local atende', async t => {
  const {service,call,draft} = await served(t);
  const b = draft();
  const [item] = pendencias(service.queue.view()).paraVoce;
  const {result} = await call({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'rodizio_aprovar',arguments:item}});
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,/Nada foi aprovado/);
  assert.equal(b.status,'draft');
});

integration('/mcp aprova o item mostrado pelo método do comando local', async t => {
  const {service,call,draft} = await served(t);
  const b = draft();
  const [item] = pendencias(service.queue.view()).paraVoce;
  const answer = await call({jsonrpc:'2.0',id:5,method:'rodizio/aprovar',params:{item}});
  assert.deepEqual(answer.result,{id:b.id,status:'queued'});
  assert.equal(b.status,'queued');
});

integration('/mcp responde 202 sem corpo a uma notificação', async t => {
  const {rpc} = await served(t);
  const r = await rpc({jsonrpc:'2.0',method:'notifications/initialized'});
  assert.equal(r.status,202);
  assert.equal(await r.text(),'');
});

// The bridge as the app starts it: `rodizio mcp` over stdio, HOME pointing at a disposable ~/.rodizio-fila.
// The test plays the app, answering the bridge's question the way the app answers for the person.
function spawnBridge(t, root) {
  const child = spawn(process.execPath,['bin/rodizio-fila','mcp'],{env:{HOME:root,PATH:process.env.PATH},stdio:['pipe','pipe','pipe']});
  t.after(()=>child.kill());
  const seen = [], waiting = [];
  let ended;
  readline.createInterface({input:child.stdout}).on('line',line => {
    let m;
    try { m = JSON.parse(line); } catch { m = {raw:line}; }
    const i = waiting.findIndex(w => w.match(m));
    if (i >= 0) waiting.splice(i,1)[0].resolve(m); else seen.push(m);
  });
  let stderr = '';
  child.stderr.on('data',d => { stderr += d; });
  child.on('exit',code => { ended = {exit:code,stderr}; for (const w of waiting.splice(0)) w.resolve(ended); });
  const next = (match,ms = 8000) => {
    const i = seen.findIndex(match);
    if (i >= 0) return Promise.resolve(seen.splice(i,1)[0]);
    if (ended) return Promise.resolve(ended);
    return new Promise(resolve => {
      const w = {match,resolve:m => { clearTimeout(timer); resolve(m); }};
      const timer = setTimeout(() => { waiting.splice(waiting.indexOf(w),1); resolve({timeout:ms}); },ms);
      waiting.push(w);
    });
  };
  const send = m => child.stdin.write(JSON.stringify(m) + '\n');
  const request = m => { send(m); return next(x => x.id === m.id && !('method' in x)); };
  return {send,next,request};
}

async function bridged(t) {
  const { start } = await import('../src/fila/server.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-mcp-ponte-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home = path.join(root,'.rodizio-fila');
  fs.mkdirSync(home,{mode:0o700});
  const project = repo(root);
  const accounts = ready();
  const service = await start({home,auto:false,notify:()=>{},run:async()=>ok(),
    meters:{view:()=>accounts,profileDir:()=>home,refresh:async()=>accounts}});
  t.after(()=>service.close());
  const draft = () => {
    const {id} = service.queue.draft({project,title:'Lote',steps:[edit]});
    return service.queue.data.batches.find(b => b.id === id);
  };
  return {...spawnBridge(t,root),service,draft};
}
const app = {...hello,params:{...hello.params,capabilities:{elicitation:{form:{},url:{}}},clientInfo:{name:'claude-code',version:'2.1.334'}}};
const approveCall = (id,item) => ({jsonrpc:'2.0',id,method:'tools/call',params:{name:'rodizio_aprovar',arguments:item}});

integration('rodizio mcp leva a apresentação e a lista ao serviço com o token do panel.json', async t => {
  const {request,draft} = await bridged(t);
  const b = draft();
  const init = await request(hello);
  assert.equal(init.result?.serverInfo?.name,'rodizio');
  const list = await request({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'rodizio_pendencias',arguments:{}}});
  assert.deepEqual(list.result?.structuredContent?.paraVoce?.map(i => i.id),[b.id]);
});

integration('rodizio mcp não deixa o app chamar o método próprio do Rodízio', async t => {
  const {request,draft,service} = await bridged(t);
  const b = draft();
  const [item] = pendencias(service.queue.view()).paraVoce;
  const answer = await request({jsonrpc:'2.0',id:3,method:'rodizio/aprovar',params:{item}});
  assert.equal(answer.error?.code,-32601);
  assert.equal(b.status,'draft');
});

integration('rodizio mcp aprova só depois que a pessoa marca a caixa na pergunta', async t => {
  const {request,send,next,draft,service} = await bridged(t);
  const b = draft();
  await request(app);
  const [item] = pendencias(service.queue.view()).paraVoce;
  send(approveCall(7,item));
  const ask = await next(m => m.method === 'elicitation/create');
  assert.equal(ask.params?.message,'Rodízio · aprovar o lote "Lote"?\n' + item.frase);
  assert.equal(ask.params?.mode,'form');
  assert.deepEqual(ask.params?.requestedSchema,{type:'object',required:['aprovar'],
    properties:{aprovar:{type:'boolean',title:'Aprovar este lote',default:false}}});
  assert.equal(b.status,'draft');
  send({jsonrpc:'2.0',id:ask.id,result:{action:'accept',content:{aprovar:true}}});
  const done = await next(m => m.id === 7);
  assert.equal(done.result?.isError,undefined);
  assert.match(done.result?.content?.[0]?.text ?? '',/^Aprovado no cartão às \d\d:\d\d: "Lote" entrou na fila\.$/);
  assert.equal(b.status,'queued');
});

for (const [nome,resposta] of [['recusa',{action:'decline'}],['fecha a pergunta',{action:'cancel'}],
  ['deixa a caixa desmarcada',{action:'accept',content:{aprovar:false}}],['aceita sem a caixa',{action:'accept',content:{}}]])
  integration('rodizio mcp não aprova quando a pessoa ' + nome, async t => {
    const {request,send,next,draft,service} = await bridged(t);
    const b = draft();
    await request(app);
    const [item] = pendencias(service.queue.view()).paraVoce;
    send(approveCall(7,item));
    const ask = await next(m => m.method === 'elicitation/create');
    send({jsonrpc:'2.0',id:ask.id,result:resposta});
    const done = await next(m => m.id === 7);
    assert.equal(done.result?.isError,true);
    assert.match(done.result?.content?.[0]?.text ?? '',/Nada foi aprovado\./);
    assert.equal(b.status,'draft');
  });

integration('rodizio mcp não aprova em app que não mostra a pergunta', async t => {
  const {request,draft,service} = await bridged(t);
  const b = draft();
  await request(hello);
  const [item] = pendencias(service.queue.view()).paraVoce;
  const done = await request(approveCall(8,item));
  assert.equal(done.result?.isError,true);
  assert.match(done.result?.content?.[0]?.text ?? '',/não mostra a pergunta do Rodízio/);
  assert.equal(b.status,'draft');
});

integration('rodizio mcp não pergunta sobre item diferente do que o Rodízio mostra', async t => {
  const {request,next,draft,service} = await bridged(t);
  const b = draft();
  await request(app);
  const [item] = pendencias(service.queue.view()).paraVoce;
  const done = await request(approveCall(9,{...item,titulo:'Outro lote'}));
  assert.equal(done.result?.isError,true);
  assert.match(done.result?.content?.[0]?.text ?? '',/não é o que o Rodízio mostra agora/);
  assert.deepEqual(await next(m => m.method === 'elicitation/create',300),{timeout:300});
  assert.equal(b.status,'draft');
});

integration('rodizio mcp não aprova o lote que mudou com a pergunta aberta', async t => {
  const {request,send,next,draft,service} = await bridged(t);
  const b = draft();
  await request(app);
  const [item] = pendencias(service.queue.view()).paraVoce;
  send(approveCall(10,item));
  const ask = await next(m => m.method === 'elicitation/create');
  service.queue.action({action:'revise',id:b.id,revision:b.revision,title:'Lote',steps:[edit,read]});
  send({jsonrpc:'2.0',id:ask.id,result:{action:'accept',content:{aprovar:true}}});
  const done = await next(m => m.id === 10);
  assert.equal(done.result?.isError,true);
  assert.match(done.result?.content?.[0]?.text ?? '',/mudou depois de mostrado/);
  assert.equal(b.status,'draft');
});

integration('rodizio mcp avisa quando o serviço não responde', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-mcp-parado-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const closed = http.createServer();
  await new Promise(resolve => closed.listen(0,'127.0.0.1',resolve));
  const {port} = closed.address();
  await new Promise(resolve => closed.close(resolve));
  fs.mkdirSync(path.join(root,'.rodizio-fila'),{mode:0o700});
  fs.writeFileSync(path.join(root,'.rodizio-fila','panel.json'),JSON.stringify({port,token:'0'.repeat(64)}));
  const {request} = spawnBridge(t,root);
  const answer = await request(hello);
  assert.match(answer.error?.message ?? '',/^O serviço do Rodízio não respondeu\./);
});

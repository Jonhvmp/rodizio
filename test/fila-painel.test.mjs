import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { OPUS, presets } from '../src/fila/plan.mjs';

// Never connect this test to a personal queue. No real credentials or provider is used.
test('painel local · editar, revisar, corrigir e avaliar do início ao fim',
  { skip: !process.env.RODIZIO_PLAYWRIGHT }, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.RODIZIO_PLAYWRIGHT);
  const {start} = await import('../src/fila/server.mjs');
  const root = mkdtempSync(join(tmpdir(),'rodizio-painel-'));
  const home = join(root,'.rodizio-fila');
  mkdirSync(home,{mode:0o700});
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(home,'referencias.json'),JSON.stringify([{id:'origem',title:'Origens',criteria:['Fonte identificada.']}]));
  const accounts = [
    { id:'principal', name:'Principal', provider:'claude', state:'ready', windows:[], history:[] },
    { id:'codex', name:'Codex', provider:'codex', state:'ready', windows:[], history:[],
      models:Object.values(presets).map(p=>({model:p.model,efforts:[p.effort]})) }
  ];
  accounts.push({...accounts[1],id:'codex:pessoal',name:'GPT · pessoal',email:'pessoal@example.org'});
  const calls=[], logins=[];
  const service = await start({home, terminal:args=>logins.push(args), notify:()=>{}, auto:false, canUseErgo:()=>false,
    meters:{view:()=>accounts, profileDir:()=>home,refresh:async()=>accounts},
    run:async ({step})=>{
      calls.push(step.model);
      return { ok:true,confirmedModel:step.model,usage:{input:16,output:5},message:JSON.stringify({
        summary:'Conferi o arquivo.',decisions:[],files:[],pending:[],tests:[],
        checks:[{ok:true,evidence:'FILA.md'}],verdict:calls.length===2?'changes':'approve'}) };
    } });
  t.after(()=>service.close());
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:378,height:785}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(3200);
  const base='http://127.0.0.1:'+service.config.port;
  await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
  const open=async (id='')=>{
    await page.goto(base+'/?lote='+id+'#t='+service.config.token);
    await page.getByText('Ao vivo',{exact:true}).waitFor();
  };
  const click=name=>page.getByRole('button',{name,exact:true}).click();
  const fill=(key,value)=>page.locator('dialog [name='+key+']').fill(value);
  await open();
  await click('Ativar modo automático');
  await page.getByText('Usar modo serial',{exact:true}).waitFor();
  assert.equal(service.queue.limit,2);
  await click('Usar modo serial');
  await page.getByText('Ativar modo automático',{exact:true}).waitFor();
  assert.equal(service.queue.limit,1);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  await page.locator('[data-click="login"][data-provider="codex"]').click();
  await fill('profile','trabalho');
  await click('Conectar conta');
  await page.locator('dialog').waitFor({state:'hidden'});
  assert.deepEqual(logins,[['contas','adicionar-gpt','trabalho']]);
  await click('Novo lote');
  const gpt=page.locator('select[name=codexProfile]');
  assert.equal(await gpt.inputValue(),'codex');
  await gpt.selectOption('codex:pessoal');
  await fill('title','Controle de qualidade');
  await fill('project',process.cwd());
  await fill('step','Consulta');
  await fill('prompt','Confira a origem.');
  await page.locator('select[name=load]').selectOption('light');
  await page.locator('[name=critical]').check();
  await click('Salvar rascunho');
  await click('Editar rascunho');
  assert.equal(await gpt.inputValue(),'codex:pessoal');
  await page.locator('select[name=category]').selectOption('complex');
  await click('Salvar rascunho');
  await click('Aprovar lote');
  await page.locator('dialog').waitFor({state:'hidden'});
  const batch=service.queue.data.batches[0];
  assert.equal(batch.status,'queued');
  assert.equal(batch.codexProfile,'codex:pessoal');
  assert.equal(batch.steps[0].load,'light');
  assert.equal(batch.codexIdentity,'pessoal@example.org');
  assert.equal(batch.ergo,false);
  await service.queue.tick();
  await service.queue.tick();
  assert.equal(batch.status,'needs_changes');
  await open(batch.id);
  const feedback=page.locator('textarea[name=feedback]');
  assert.ok((await feedback.inputValue()).length>10);
  assert.equal(await page.locator('select[name=stepId]').inputValue(),batch.steps[1].id);
  const text='Confira o navegador. </textarea><img src=x>';
  const prepare = async message => {
    const target=service.queue.view().batches[0].correction.target;
    const file=join(root,'anexo.json');
    writeFileSync(file,JSON.stringify({...target,action:'cancel',feedback:message,
      validation:{commit:batch.base,tests:['Teste externo <script>'],limitations:['Sem acesso à VM.'],reportSha256:'c'.repeat(64)}}));
    const result=await promisify(execFile)(process.execPath,['bin/rodizio-fila','correcao',batch.id,file,'--sem-painel'],
      {env:{PATH:process.env.PATH,HOME:root}});
    assert.match(result.stdout,/Aguarda aprovação/);
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  };
  await prepare(text);
  await page.getByText('Correção preparada pelo agente',{exact:true}).waitFor();
  assert.equal(await feedback.inputValue(),text);
  assert.equal(await page.locator('dialog img').count(),0);
  assert.equal(batch.status,'needs_changes');
  await page.getByText('Sem acesso à VM.',{exact:true}).waitFor();
  await page.getByText('Ver resultados (1) e identificação').click();
  await page.getByText('Teste externo <script>',{exact:true}).waitFor();
  assert.ok(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await fill('feedback','Minha edição');
  await prepare('Outra sugestão.');
  await page.getByText(/Mantivemos sua edição/).waitFor();
  assert.equal(await feedback.inputValue(),'Minha edição');
  await page.keyboard.press('Escape');
  await page.locator('[data-batch="'+batch.id+'"]').click();
  assert.equal(await feedback.inputValue(),'Outra sugestão.');
  await page.locator('select[name=stepId]').selectOption(batch.steps[0].id);
  await fill('feedback','Verifique novamente.');
  await click('Aprovar correção');
  await page.locator('dialog').waitFor({state:'hidden'});
  assert.equal(batch.steps[0].feedback,'Verifique novamente.');
  assert.equal(batch.validation.commit,batch.base);
  await service.queue.tick();
  await service.queue.tick();
  assert.equal(batch.status,'done');
  assert.deepEqual(calls,['gpt-6.3-astra',OPUS,'gpt-6.3-astra',OPUS]);
  await open(batch.id);
  await click('Avaliar entrega');
  await page.locator('select[name=referenceId]').selectOption('origem');
  await page.locator('select[name=firstPass]').selectOption('no');
  await fill('minutes','10');
  await fill('omissions','1');
  await click('Salvar avaliação');
  await page.locator('dialog').waitFor({state:'hidden'});
  await click('Qualidade');
  assert.deepEqual(service.queue.view().feedback,{count:1,firstPass:0,minutes:10,omissions:1});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  // Keep the CLI, its accounts and the repository inside the disposable fixture.
  const exec=promisify(execFile);
  const env={PATH:process.env.PATH,HOME:root};
  const cli=(...args)=>exec(process.execPath,['bin/rodizio-fila',...args],{env});
  const project=join(root,'projeto');
  await exec('git',['init','-q',project],{env});
  await exec('git',['-C',project,'-c','user.name=Teste','-c','user.email=teste@example.com',
    '-c','core.hooksPath=/dev/null','commit','--allow-empty','-qm','base'],{env});
  accounts[0].email='claude@example.com';
  accounts[1].email='codex@example.com';
  assert.match((await cli('paralelismo','automatico','--segunda','codex:pessoal')).stdout,/Automático/);
  assert.equal(JSON.parse((await cli('recursos','--json')).stdout).secondary,'codex:pessoal');
  assert.match((await cli('paralelismo','serial')).stdout,/Serial/);
  const job=join(root,'pedido.json');
  writeFileSync(job,JSON.stringify({title:'Lote elegível',project,critical:true,ergo:false,
    steps:[{title:'Listar',mode:'read',category:'complex',prompt:'Confira a árvore.'}]}));
  assert.match((await cli('autonomia','ativar',project)).stdout,/Autonomia ativa/);
  assert.match((await cli('lote',job,'--sem-painel')).stdout,/aprovação automática/);
  const auto=service.queue.data.batches[0];
  assert.equal(auto.status,'queued');
  await open(auto.id);
  await page.getByText(/Lote aprovado automaticamente/).waitFor();
  await page.keyboard.press('Escape');
  assert.match((await cli('lote',job,'--sem-painel','--manual')).stdout,/Rascunho/);
  assert.equal(service.queue.data.batches[0].status,'draft');
  assert.match((await cli('autonomia','correcoes','automaticas')).stdout,/Correções automáticas/);
  service.queue.run=async ({step})=>({ok:true,confirmedModel:step.model,message:JSON.stringify({
    summary:'Falta um teste.',blocker:'external',checks:[{ok:false,evidence:'Sem banco.'}],decisions:[],files:[],pending:['Teste de integração.'],tests:[]})});
  await service.queue.tick();
  await service.queue.tick();
  assert.equal(auto.steps[0].attempts,1);
  await open(auto.id);
  await page.locator('dialog').getByText(/Validação externa necessária/).first().waitFor();
  assert.ok(await page.locator('dialog').getByText('Aguardando testes',{exact:true}).count()>0);
  assert.equal(await page.getByRole('button',{name:'Aprovar correção'}).count(),0);
  assert.equal(await feedback.count(),0);
  assert.match((await cli('fila')).stdout,/Aguardando testes/);
  const proof=join(root,'testes.json');
  const target=service.queue.view().batches.find(b=>b.id===auto.id).correction.target;
  writeFileSync(proof,JSON.stringify({...target,validation:{commit:auto.base,reportSha256:'d'.repeat(64),
    tests:['Teste de integração passou.'],limitations:['Banco local.']}}));
  assert.match((await cli('correcao',auto.id,proof,'--sem-painel')).stdout,/Retomada automática/);
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('dialog').getByText(/Testes anexados à retomada/).waitFor();
  assert.equal(auto.status,'queued');
  assert.equal(service.queue.data.batches[0].status,'draft');
  assert.match((await cli('autonomia','desativar')).stdout,/Autonomia desligada/);
  assert.match((await cli('lote',job,'--sem-painel')).stdout,/Rascunho/);
  assert.deepEqual(errors,[]);
});

// When the queue runs the declared checks itself, the attempt keeps a proof with no commit, tree or file count.
test('painel local · abre o lote cuja tentativa tem testes rodados pelo próprio Rodízio',
  { skip: !process.env.RODIZIO_PLAYWRIGHT }, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.RODIZIO_PLAYWRIGHT);
  const {start} = await import('../src/fila/server.mjs');
  const root = mkdtempSync(join(tmpdir(),'rodizio-painel-'));
  const home = join(root,'.rodizio-fila');
  mkdirSync(home,{mode:0o700});
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const accounts = [
    { id:'principal', name:'Principal', provider:'claude', state:'ready', windows:[], history:[], email:'claude@example.com' },
    { id:'codex', name:'Codex', provider:'codex', state:'ready', windows:[], history:[], email:'codex@example.com',
      models:Object.values(presets).map(p=>({model:p.model,efforts:[p.effort]})) }
  ];
  const service = await start({home, terminal:()=>{}, notify:()=>{}, auto:false, canUseErgo:()=>false,
    meters:{view:()=>accounts, profileDir:()=>home, refresh:async()=>accounts}, run:async()=>({ok:false}) });
  t.after(()=>service.close());
  const exec=promisify(execFile);
  const env={PATH:process.env.PATH,HOME:root};
  const project=join(root,'projeto');
  await exec('git',['init','-q',project],{env});
  await exec('git',['-C',project,'-c','user.name=Teste','-c','user.email=teste@example.com',
    '-c','core.hooksPath=/dev/null','commit','--allow-empty','-qm','base'],{env});
  const job=join(root,'pedido.json');
  writeFileSync(job,JSON.stringify({title:'Lote com testes do Rodízio',project,ergo:false,
    steps:[{title:'Editar',mode:'write',category:'routine',prompt:'Corrija o texto.'}]}));
  await exec(process.execPath,['bin/rodizio-fila','lote',job,'--sem-painel'],{env});
  const batch=service.queue.data.batches[0];
  const step=batch.steps[0];
  step.log=[{agent:'codex',at:Date.now()-60000,endedAt:Date.now(),verdict:'pass',
    validation:{by:'rodizio',batchId:batch.id,stepId:step.id,attempt:1,snapshot:'a'.repeat(64),
      tests:['app: npm test passou com 12 testes.'],limitations:['Sem navegador nesta cópia.'],reportSha256:'e'.repeat(64)}}];
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(3200);
  const base='http://127.0.0.1:'+service.config.port;
  await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
  await page.goto(base+'/#t='+service.config.token);
  await page.getByText('Ao vivo',{exact:true}).waitFor();
  await page.locator('nav button[data-tab="queue"]').click();
  await page.locator('button.batch[data-batch="'+batch.id+'"]').click();
  assert.deepEqual(errors,[]);
  assert.equal(await page.locator('dialog').evaluate(d=>d.open),true);
  await page.locator('dialog').getByText('Tentativas (1)').click();
  await page.locator('dialog').getByText('Testes rodados pelo Rodízio · tentativa 1',{exact:true}).waitFor();
  await page.locator('dialog').getByText('Sem navegador nesta cópia.',{exact:true}).waitFor();
  assert.equal(await page.locator('dialog').getByText(/Commit ·|arquivos conferidos/).count(),0);
});

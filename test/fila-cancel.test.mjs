import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { presets } from '../src/fila/plan.mjs';

const [major, minor] = process.versions.node.split('.').map(Number);
const integration = process.platform === 'linux' && (major > 22 || major === 22 && minor >= 13) ? test : test.skip;

// Use a disposable service and a different HOME for each test. No real agents.
async function fixture(t, run = async () => assert.fail('Não deveria executar')) {
  const { start } = await import('../src/fila/server.mjs');
  const root = mkdtempSync(join(tmpdir(), 'rodizio-cancel-'));
  const home = join(root, '.rodizio-fila');
  const project = join(root, 'repo');
  mkdirSync(home, {mode:0o700});
  mkdirSync(project);
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git', ['-C',project,'-c','core.hooksPath=/dev/null',
    '-c','commit.gpgsign=false',...args]);
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','base');
  const accounts = [
    {id:'principal', provider:'claude', state:'ready'},
    {id:'codex', provider:'codex', state:'ready',
      models:Object.values(presets).map(p => ({model:p.model, efforts:[p.effort]}))},
  ];
  const service = await start({home, run, auto:false, notify:()=>{},
    meters:{view:()=>accounts, profileDir:()=>home, refresh:async()=>accounts}});
  t.after(() => service.close());
  const q = service.queue;
  function batch(approve = true) {
    const {id,revision} = q.draft({title:'Mesmo nome', project,
      steps:[{title:'Conferir', prompt:'Confira a cópia.', mode:'write', criteria:['Há evidência.']}]});
    const b = q.data.batches[0];
    if (approve) q.action({action:'approve', id, revision, profile:b.profile,
      preferences:b.steps.map(s=>s.prefer), ergo:false});
    return b;
  }
  const cli = async (...args) => (await promisify(execFile)(process.execPath, ['bin/rodizio-fila',...args],
    {env:{HOME:root, PATH:process.env.PATH}, timeout:10000})).stdout;
  return {q, batch, cli};
}

integration('cancelar pelo identificador inteiro preserva o histórico e não mexe no outro lote', async t => {
  const {q,batch,cli} = await fixture(t);
  const b = batch(), other = batch();
  assert.match(await cli('--help'), /cancelar ID/);
  for (const bad of [[],[b.id.slice(0,6)],[b.steps[0].id],['ffffffffffffffff'],[b.id,other.id]]) {
    await assert.rejects(cli('cancelar',...bad));
  }
  assert.equal(b.status,'queued');
  const receipt = JSON.parse(await cli('cancelar',b.id,'--json'));
  assert.equal(receipt.id,b.id);
  assert.equal(receipt.status,'cancelled');
  assert.equal(receipt.previous,'queued');
  assert.equal(receipt.active,false);
  const persisted = JSON.parse(await cli('tarefa','detalhes',b.id,'--json'));
  assert.equal(persisted.status,'cancelled');
  assert.equal(persisted.steps[0].attempts,0);
  const count = q.data.events.length;
  assert.match(await cli('tarefa','cancelar',b.id), /já estava cancelado/i);
  assert.equal(q.data.events.length,count);
  assert.equal(other.status,'queued');
  assert.equal(q.data.paused,false);
});

integration('cancelamento respeita a revisão, a conclusão e a pausa geral', async t => {
  const {q,batch,cli} = await fixture(t);
  q.action({action:'pause'});
  const b = batch(false);
  assert.throws(() => q.action({action:'cancel',id:b.id,revision:'antiga'},true), /mudou/);
  assert.equal(b.status,'draft');
  assert.match(await cli('cancelar',b.id), /cancelado/i);
  const done = batch();
  q.transition(done,'done');
  await assert.rejects(cli('cancelar',done.id), /concluído/i);
  assert.equal(done.status,'done');
  assert.equal(q.data.paused,true);
});

integration('cancelar em execução espera o encerramento e conserva a cópia e o relatório', async t => {
  const started = Promise.withResolvers();
  const {q,batch,cli} = await fixture(t, async ({batch,signal,out}) => {
    writeFileSync(join(batch.dir,'parcial.txt'),'mudança local');
    writeFileSync(join(out,'ENTREGA.md'),'parcial');
    started.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    await sleep(300);
    signal.throwIfAborted();
  });
  const b = batch();
  const tick = q.tick();
  await Promise.race([started.promise, tick.then(()=>assert.fail('Executor não iniciou'))]);
  const other = batch();
  const receipt = JSON.parse(await cli('cancelar',b.id,'--json'));
  assert.equal(receipt.previous,'running');
  assert.equal(receipt.active,false);
  assert.equal(q.jobs.has(b.id),false);
  await tick;
  assert.equal(b.status,'cancelled');
  assert.equal(other.status,'queued');
  const attempt = b.steps[0].log.at(-1);
  assert.equal(attempt.verdict,'cancelled');
  assert.equal(readFileSync(join(b.dir,'parcial.txt'),'utf8'),'mudança local');
  assert.equal(readFileSync(join(attempt.dir,'ENTREGA.md'),'utf8'),'parcial');
});

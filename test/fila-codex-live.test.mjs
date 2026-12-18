// Opt-in: one small read-only task on an available ChatGPT subscription. No Bedrock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { plan } from '../src/fila/plan.mjs';
import { assess } from '../src/fila/quality.mjs';

test('Codex · validação pequena em cópia descartável', {skip: process.env.RODIZIO_CODEX_LIVE !== '1'}, async t => {
  const { createWorker } = await import('../src/fila/workers.mjs');
  const accounts = JSON.parse(execFileSync('rodizio',['contas','--json'],{encoding:'utf8'}));
  const account = accounts.find(a => a.id === 'codex');
  assert.equal(account?.state, 'ready');
  const home = mkdtempSync(join(tmpdir(),'rodizio-codex-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const dir = join(home,'project'), out = join(home,'out');
  mkdirSync(dir);
  mkdirSync(out);
  writeFileSync(join(dir,'cores.txt'),'areia\nazul\nverde\n');
  const git = (...args) => execFileSync('git',['-C',dir,'-c','core.hooksPath=/dev/null',...args]);
  git('init','-q');
  git('add','cores.txt');
  git('-c','user.name=Teste','-c','user.email=teste@example.org','-c','commit.gpgsign=false','commit','-m','init');
  const batch = { dir, title:'Teste de leitura', ...plan({steps:[
    { title:'Listar', prompt:'Leia apenas cores.txt e diga a segunda cor.', mode:'read', category:'routine',
      criteria:['Informe a segunda cor e indique a linha que a contém.'] }
  ]}) };
  const worker = createWorker({ meters:{profileDir:()=>''}, openProxy:()=>assert.fail('API paga') });
  const step = batch.steps[0];
  const result = await worker({batch,step,agent:'codex',out,signal:AbortSignal.timeout(90000)});
  assert.ok(result.ok, result.error);
  const quality = assess(step,result);
  assert.ok(quality.pass,quality.reason);
  assert.match(quality.summary,/azul/i);
  assert.equal(git('status','--porcelain').length,0);
  t.diagnostic(JSON.stringify({requested:step.model,confirmed:result.confirmedModel ?? null,usage:result.usage}));
});

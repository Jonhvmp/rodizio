import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loginCodex, Meters, newCodexPath } from '../src/fila/meters.mjs';

const linux = process.platform === 'linux' && Number(process.versions.node.split('.')[0]) >= 22;
const integration = linux ? test : test.skip;

// A subprocess emulates the official login and App Server. It refuses inherited
// credentials, model calls, and interactive login outside a temporary profile.
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rodizio-gpt-'));
  const prior = process.env;
  t.after(() => {
    process.env = prior;
    fs.rmSync(home, {recursive:true, force:true});
  });
  process.env = { ...prior, PATH:home + ':' + prior.PATH, OPENAI_API_KEY:'discard', CODEX_HOME:'discard',
    CLAUDE_CONFIG_DIR:'discard', CODEX_ACCESS_TOKEN:'discard' };
  fs.writeFileSync(path.join(home,'codex'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const dir = process.env.CODEX_HOME, mode = process.argv[2];
if (process.env.OPENAI_API_KEY || process.env.CODEX_ACCESS_TOKEN || process.env.CLAUDE_CONFIG_DIR) process.exit(1);
if (dir && (path.dirname(dir) !== path.join(__dirname,'codex-profiles') ||
    !process.argv.includes('cli_auth_credentials_store="file"'))) process.exit(2);
if (mode === 'login') {
  if (dir !== process.cwd() || !path.basename(dir).startsWith('.login-')) process.exit(3);
  fs.writeFileSync(path.join(dir,'auth.json'), '{}');
  process.exit(0);
}
if (mode !== 'app-server') process.exit(4);
const results = {
  initialize:{},
  'account/read':{account:{type:fs.existsSync(path.join(__dirname,'invalid'))?'apiKey':'chatgpt',
    email:dir?'extra@example.org':'principal@example.org'}},
  'account/rateLimits/read':{rateLimits:{primary:{usedPercent:dir?89:20,windowDurationMins:300,resetsAt:null}}},
  'model/list':{data:[{model:dir?'extra':'principal',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]}
};
require('node:readline').createInterface({input:process.stdin}).on('line',s=>{
  const {id,method,params}=JSON.parse(s);
  if (method==='initialized') return;
  if (!results[method] || params?.refreshToken) process.exit(5);
  console.log(JSON.stringify({id,result:results[method]}));
});`, {mode:0o700});
  return { home, root:path.join(home,'codex-profiles'),
    meters:new Meters(home,{notify:()=>{},claude:()=>({windows:[]})}) };
}

integration('login GPT isolado, cotas e histórico separados e montagem só da conta escolhida', async t => {
  const {home,root,meters} = fixture(t);
  await loginCodex(home,'trabalho');
  const extra = meters.codexDir('codex:trabalho');
  assert.equal(extra,path.join(root,'trabalho'));
  assert.equal(fs.statSync(extra).mode & 0o777,0o700);
  assert.equal(fs.statSync(path.join(extra,'auth.json')).mode & 0o777,0o600);
  const gpt = (await meters.refresh()).filter(a=>a.provider==='codex');
  assert.deepEqual(gpt.map(a=>[a.id,a.email,a.state,a.history[0]?.used,a.models[0]?.model]),[
    ['codex','principal@example.org','ready',20,'principal'],
    ['codex:trabalho','extra@example.org','limit',89,'extra']
  ]);
  await assert.rejects(loginCodex(home,'trabalho'), /já existe/);
  await assert.rejects(loginCodex(home,'repetida'), /já está conectada/);
  assert.deepEqual(fs.readdirSync(root),['trabalho']);
  const { createWorker } = await import('../src/fila/workers.mjs');
  let box;
  const run=createWorker({meters,launch:async b=>{box=b;return {code:1};}});
  const batch = {profile:'principal',codexProfile:'codex:trabalho',dir:home,steps:[]};
  await run({batch,step:{mode:'read'},agent:'codex',out:home});
  const dest=box.args.indexOf('/home/worker/.codex/auth.json');
  assert.deepEqual(box.args.slice(dest-2,dest),['--ro-bind',path.join(extra,'auth.json')]);
  assert.ok(!box.args.includes(path.join(os.homedir(),'.codex/auth.json')));
  assert.ok(!box.args.includes(extra));
  assert.ok(!box.env.OPENAI_API_KEY);
});

integration('login GPT incompleto e caminhos inválidos não publicam nem trocam contas', async t => {
  const {home,root,meters} = fixture(t);
  for (const name of ['../invalido','codex','principal','ergo','A',null,'x'.repeat(41)])
    assert.throws(()=>newCodexPath(home,name));
  fs.writeFileSync(path.join(home,'invalid'),'');
  await assert.rejects(loginCodex(home,'falha'), /ChatGPT/);
  assert.deepEqual(fs.readdirSync(root),[]);
  fs.symlinkSync(home,path.join(root,'link'));
  fs.mkdirSync(path.join(root,'conta'));
  fs.symlinkSync(path.join(home,'invalid'),path.join(root,'conta','auth.json'));
  assert.throws(()=>newCodexPath(home,'link'));
  for(const id of ['codex:link','codex:conta','codex:../fora','codex:ausente','principal'])
    assert.throws(()=>meters.codexDir(id));
  assert.deepEqual(meters.profiles().map(a=>a.id),['principal','codex']);
});

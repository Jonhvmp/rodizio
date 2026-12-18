import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Governor, heavyRequested, unitMetrics } from '../src/fila/resources.mjs';
import { openUnit } from '../src/fila/unit.mjs';

function machine(home = '.') {
  let time = 0;
  const metrics = {available:15, swapFree:12, diskFree:32, temperature:62,
    memoryPressure:0, ioPressure:0, busy:3, idle:7, heavyWaiting:false};
  const governor = new Governor(home, { sample:()=>metrics, clock:()=>time });
  const read = (ms=5000) => { time+=ms; return governor.update([]); };
  const second = () => governor.admission('light',[{load:'light'}]);
  return {governor, metrics, read, second, advance:ms=>time+=ms};
}

function withLimit(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rodizio-maquina-'));
  fs.writeFileSync(path.join(dir, 'maquina.json'), typeof content === 'string' ? content : JSON.stringify(content));
  return dir;
}

test('segunda vaga exige 60 s consecutivos, reserva e telemetria válida',()=>{
  const {governor,metrics,read,second,advance}=machine();
  read(0);
  assert.equal(governor.admission('light',[]),'');
  for (let i=0;i<11;i++) read();
  assert.match(second(),/60 s/);
  read();
  assert.equal(second(),'');
  metrics.heavyWaiting=true;
  read();
  assert.match(second(),/prioridade.*16 GiB/);
  assert.equal(governor.admission('light',[]),'');
  metrics.heavyWaiting=false;
  metrics.available=11.99;
  read();
  assert.match(second(),/12 GiB/);
  assert.match(governor.admission('heavy',[]),/15 GiB/);
  metrics.available=12;
  read();
  assert.match(second(),/60 s/);
  for (let i=0;i<12;i++) read();
  assert.equal(second(),'');
  assert.equal(governor.view().limits.light.gib,3);
  assert.equal(governor.view().limits.heavy.gib,9);
  metrics.available=11.99;
  read();
  assert.match(second(),/12 GiB/);
  metrics.available=13.5;
  read();
  assert.match(second(),/60 s/);
  advance(12000);
  assert.match(governor.admission('light',[]),/telemetria/);
  metrics.temperature=undefined;
  read();
  assert.match(governor.admission('light',[]),/telemetria/);
  metrics.temperature=60;
  read();
  assert.match(second(),/60 s/);
});

test('pressão comum bloqueia entradas, pressão crítica dispara uma vez e aguarda 120 s',()=>{
  for (const [key,value,critical] of [['available',9,3],['temperature',87,95],['memoryPressure',6,16],
    ['ioPressure',11],['diskFree',19],['swapFree',7]]) {
    const {governor,metrics,read,second}=machine();
    const original=metrics[key];
    metrics[key]=value;
    for (let i=0;i<4;i++) assert.equal(read(),undefined);
    assert.ok(governor.admission('light',[]));
    if (critical) {
      metrics[key]=critical;
      assert.equal(read(),undefined);
      assert.equal(read(),undefined);
      assert.match(read(),/Proteção/);
      assert.equal(read(),undefined);
    }
    metrics[key]=original;
    for (let i=0;i<24;i++) read();
    assert.match(governor.admission('light',[]),/120 s/);
    read();
    assert.equal(second(),'');
  }
});

test('um pico térmico isolado permite só uma leve após resfriamento medido',()=>{
  const {governor,metrics,read,second}=machine();
  read();
  metrics.temperature=87;
  read();
  assert.match(governor.admission('light',[]),/85 °C/);
  metrics.temperature=70;
  for(let i=0;i<6;i++) read();
  assert.ok(governor.reason);
  read();
  assert.equal(governor.view().limited,true);
  assert.equal(governor.admission('light',[]),'');
  assert.match(second(),/120 s/);
  assert.match(governor.admission('heavy',[]),/120 s/);
  metrics.heavyWaiting=true;
  read();
  assert.equal(governor.admission('light',[]),'');
  assert.match(governor.admission('heavy',[]),/prioridade/);
  metrics.heavyWaiting=false;
  for(let i=0;i<16;i++) read();
  assert.match(second(),/120 s/);
  read();
  assert.equal(governor.view().limited,false);
  assert.equal(second(),'');
  assert.equal(governor.admission('heavy',[]),'');
});

test('um novo pico não encurta pressão anterior nem calor persistente',()=>{
  for (const alert of [{temperature:90},{temperature:95},{temperature:87,memoryPressure:6},
    {temperature:87,ioPressure:11},{available:9},{swapFree:7},{diskFree:19},
    'repeated','gap','invalid']) {
    const {governor,metrics,read}=machine();
    const ok={...metrics};
    read();
    Object.assign(metrics,typeof alert==='string'?{temperature:87}:alert);
    read();
    if(alert==='repeated') read();
    if(alert==='gap') read(15000);
    if(alert==='invalid'){ metrics.available=undefined;read(); }
    Object.assign(metrics,ok);
    read();
    metrics.temperature=87;
    read();
    metrics.temperature=65;
    for(let i=0;i<24;i++) read();
    assert.equal(governor.view().limited,false);
    assert.match(governor.admission('light',[]),/120 s/);
    read();
    assert.equal(governor.admission('light',[]),'');
  }
});

test('um pico isolado requer trinta segundos frios e reservas antes de liberar',()=>{
  const {governor,metrics,read}=machine();
  read();
  for (const temp of [88,68,69,70,81,70,69,69,70,68,69,76]) {
    metrics.temperature=temp;
    read();
    assert.ok(governor.reason);
  }
  metrics.temperature=75;
  metrics.available=11.9;
  read();
  assert.ok(governor.reason);
  metrics.available=12;
  read();
  assert.equal(governor.view().limited,true);
});


test('o limite do maquina.json troca os 85 °C e leva junto o resfriamento do pico isolado',()=>{
  const {governor,metrics,read}=machine(withLimit({temperatura:90}));
  read();
  metrics.temperature=89;
  read();
  assert.equal(governor.admission('light',[]),'');
  metrics.temperature=92;
  read();
  assert.match(governor.admission('light',[]),/acima de 90 °C/);
  metrics.temperature=80;
  for(let i=0;i<6;i++) read();
  assert.ok(governor.reason);
  read();
  assert.equal(governor.view().limited,true);
  metrics.temperature=95;
  read();
  read();
  assert.match(read(),/Proteção/);
});


test('o limite de disco do maquina.json troca os 10% de pressão',()=>{
  const {governor,metrics,read}=machine(withLimit({disco:25}));
  read();
  metrics.ioPressure=20;
  read();
  assert.equal(governor.admission('light',[]),'');
  metrics.ioPressure=26;
  read();
  assert.match(governor.admission('light',[]),/disco acima de 25%/);
});

test('a memória do maquina.json troca os 10 GiB livres exigidos para começar',()=>{
  const {governor,metrics,read}=machine(withLimit({memoria:5}));
  metrics.available=5.5;
  read();
  read();
  assert.equal(governor.admission('light',[]),'');
  metrics.available=4.9;
  read();
  assert.match(governor.admission('light',[]),/Menos de 5 GiB disponíveis/);
});

test('a memória do maquina.json troca os 8 GiB de swap livre pela memória menos 2',()=>{
  const {governor,metrics,read}=machine(withLimit({memoria:5}));
  metrics.available=6;
  metrics.swapFree=3;
  read();
  read();
  assert.equal(governor.admission('light',[]),'');
  metrics.swapFree=2.9;
  read();
  assert.match(governor.admission('light',[]),/Menos de 3 GiB de swap livre/);
});

test('a memória do maquina.json leva junto a reserva da carga pesada e da segunda etapa',()=>{
  const {governor,metrics,read,second}=machine(withLimit({memoria:5}));
  metrics.available=9.9;
  read();
  read();
  assert.match(governor.admission('heavy',[]),/Aguardando 10 GiB/);
  metrics.available=6.9;
  for (let i=0;i<14;i++) read();
  assert.match(second(),/Aguardando 7 GiB/);
  metrics.available=7;
  read();
  assert.match(second(),/60 s/);
  for (let i=0;i<12;i++) read();
  assert.equal(second(),'');
});

test('a memória do maquina.json leva junto a proteção crítica, em 40% do limite',()=>{
  const {metrics,read}=machine(withLimit({memoria:5}));
  read();
  metrics.available=3;
  for (let i=0;i<4;i++) assert.equal(read(),undefined);
  metrics.available=1.9;
  assert.equal(read(),undefined);
  assert.equal(read(),undefined);
  assert.match(read(),/Proteção/);
});

test('memória fora da faixa no maquina.json bloqueia entradas e diz como consertar',()=>{
  for (const content of [{memoria:3},{memoria:17},{memoria:4.5},{memoria:'5'}]) {
    const {governor,read}=machine(withLimit(content));
    read();
    read();
    assert.match(governor.admission('light',[]),/maquina\.json.*rodizio fila memoria \(4 a 16\)/);
  }
});

test('rodizio fila memoria mostra o limite, grava um novo e recusa fora da faixa',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-cli-memoria-'));
  const file=path.join(root,'.rodizio-fila','maquina.json');
  const run=(...args)=>spawnSync(process.execPath,['bin/rodizio-fila','fila','memoria',...args],
    {env:{HOME:root,PATH:process.env.PATH},encoding:'utf8',timeout:10000});
  let r=run();
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/10 GiB/);
  assert.equal(run('5').status,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{memoria:5});
  assert.match(run().stdout,/5 GiB/);
  for (const bad of ['3','17','4.5','cinco']) {
    r=run(bad);
    assert.notEqual(r.status,0);
    assert.match(r.stderr,/4 a 16/);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{memoria:5});
});

test('limite fora da faixa ou maquina.json ilegível bloqueia entradas e diz como consertar',()=>{
  const temperature=/maquina\.json.*rodizio fila temperatura/, disk=/maquina\.json.*rodizio fila disco/;
  for (const [content,pattern] of [[{temperatura:99},temperature],[{temperatura:69},temperature],[{temperatura:90.5},temperature],
    [{temperatura:'90'},temperature],[{disco:51},disk],[{disco:4},disk],[{disco:12.5},disk],[{disco:'25'},disk],['{',temperature],['{',disk]]) {
    const {governor,read}=machine(withLimit(content));
    read();
    read();
    assert.match(governor.admission('light',[]),pattern);
  }
});

test('rodizio fila temperatura e disco mostram o limite, gravam um novo e recusam fora da faixa',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-cli-maquina-'));
  const file=path.join(root,'.rodizio-fila','maquina.json');
  const saved=()=>JSON.parse(fs.readFileSync(file,'utf8'));
  const run=(...args)=>spawnSync(process.execPath,['bin/rodizio-fila','fila',...args],
    {env:{HOME:root,PATH:process.env.PATH},encoding:'utf8',timeout:10000});
  let r=run('temperatura');
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/85 °C/);
  r=run('disco');
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/10%/);
  assert.equal(run('temperatura','90').status,0);
  assert.equal(run('disco','25').status,0);
  assert.deepEqual(saved(),{temperatura:90,disco:25});
  assert.match(run('temperatura').stdout,/90 °C/);
  assert.match(run('disco').stdout,/25%/);
  for (const [kind,bad,range] of [['temperatura','99',/70 a 92/],['temperatura','69',/70 a 92/],['temperatura','noventa',/70 a 92/],
    ['temperatura','90.5',/70 a 92/],['disco','51',/5 a 50/],['disco','4',/5 a 50/],['disco','12.5',/5 a 50/]]) {
    r=run(kind,bad);
    assert.notEqual(r.status,0);
    assert.match(r.stderr,range);
  }
  assert.deepEqual(saved(),{temperatura:90,disco:25});
});

test('com a trava pesada pedida, a etapa leve entra com a memória de entrada mais 3 GiB e a pesada espera',()=>{
  const {governor,metrics,read}=machine();
  metrics.heavyWaiting=true;
  read(0);
  assert.equal(governor.admission('light',[]),'');
  assert.match(governor.admission('heavy',[]),/prioridade/);
  metrics.available=12.9;
  read();
  assert.match(governor.admission('light',[]),/prioridade.*13 GiB/);
  const low=machine(withLimit({memoria:5}));
  low.metrics.heavyWaiting=true;
  low.metrics.available=8;
  low.read(0);
  assert.equal(low.governor.admission('light',[]),'');
  low.metrics.available=7.9;
  low.read();
  assert.match(low.governor.admission('light',[]),/prioridade.*8 GiB/);
});

// Opt in on Fedora. A writer outside the queue, as another session's test gate, with a disposable lock.
test('a etapa leve não pega a trava pesada: entra com o escritor de fora e não o segura',
  {skip:process.env.RODIZIO_SYSTEMD_TEST!=='1',timeout:30000},async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-leve-'));
    const lock=path.join(tmp,'test.lock');
    const units=[];
    let writer;
    t.after(async()=>{
      writer?.stdin.end();
      await Promise.allSettled(units.map(({host,ctrl})=>{ ctrl.abort(); return host.close(); }));
      fs.rmSync(tmp,{recursive:true,force:true});
    });
    const open=(load='light')=>{
      const ctrl=new AbortController();
      const host=openUnit(load,ctrl.signal,{lock,parent:null});
      units.push({host,ctrl});
      return host;
    };
    const a=open();
    await a.ready;
    writer=spawn('/usr/bin/flock',['-x','-n',lock,'/bin/sh','-c','echo pronto; read line']);
    const answer=await new Promise(resolve=>{
      writer.stdout.once('data',data=>resolve(String(data).trim()));
      writer.once('exit',code=>resolve('saiu com '+code));
    });
    assert.equal(answer,'pronto');
    await assert.doesNotReject(open().ready);
    await assert.rejects(open('heavy').ready,{locked:true});
  });

// Opt in explicitly on Fedora. Use a disposable lock and no model, network or real accounts.
test('Fedora aplica limites nas duas unidades, a pesada espera o escritor e a árvore cancelada é recolhida',
  {skip:process.env.RODIZIO_SYSTEMD_TEST!=='1',timeout:30000},async t=>{
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'rodizio-units-'));
    const lock=path.join(tmp,'test.lock');
    const units=[];
    let writer;
    t.after(async()=>{
      writer?.stdin.end();
      await Promise.allSettled(units.map(({host,ctrl})=>{ ctrl.abort(); return host.close(); }));
      fs.rmSync(tmp,{recursive:true,force:true});
    });
    function open(load='light') {
      const ctrl=new AbortController();
      const host=openUnit(load,ctrl.signal,{lock,parent:null});
      units.push({host,ctrl});
      return host;
    }
    const a=open(), b=open();
    await Promise.all([a.ready,b.ready]);
    assert.notEqual(a.dir,b.dir);
    assert.equal(Number(fs.readFileSync(path.join(a.dir,'memory.max'),'utf8')),3*1024**3);
    assert.ok(unitMetrics(a.dir,null,0).tasks>0);
    assert.equal(heavyRequested(lock),false);
    const box={env:{PATH:'/usr/bin:/bin'},args:['--ro-bind','/usr','/usr','--symlink','usr/bin','/bin',
      '--symlink','usr/lib64','/lib64','--symlink','usr/lib','/lib','--dev','/dev','--proc','/proc']};
    const launch=(host,command)=>host.request('launch',{box,command,input:''});
    assert.equal((await launch(a,['/usr/bin/echo','ok'])).stdout,'ok\n');
    const sleeper=assert.rejects(launch(b,['/usr/bin/sleep','25']));
    // The light units hold no lock, so the writer gets it while both run.
    writer=spawn('/usr/bin/flock',['-x','-o',lock,'/bin/sh','-c','echo ready; read line']);
    const stopped=once(writer,'close');
    await once(writer.stdout,'data');
    assert.equal(heavyRequested(lock),true);
    const exclusive=open('heavy');
    await assert.rejects(exclusive.ready,{locked:true});
    await exclusive.close();
    units[1].ctrl.abort();
    await Promise.all([sleeper,b.close()]);
    assert.equal(fs.existsSync(b.dir),false);
    assert.equal((await launch(a,['/usr/bin/echo','continua'])).code,0);
    await a.close();
    writer.stdin.end('\n');
    await stopped;
    assert.equal(heavyRequested(lock),false);
    const heavy=open('heavy');
    await heavy.ready;
    assert.equal(heavyRequested(lock),true);
    await heavy.close();
  });

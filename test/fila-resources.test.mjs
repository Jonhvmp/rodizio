import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Governor, heavyRequested, unitMetrics } from '../src/fila/resources.mjs';
import { openUnit } from '../src/fila/unit.mjs';

function machine() {
  let time = 0;
  const metrics = {available:15, swapFree:12, diskFree:32, temperature:62,
    memoryPressure:0, ioPressure:0, busy:3, idle:7, heavyWaiting:false};
  const governor = new Governor('.', { sample:()=>metrics, clock:()=>time });
  const read = (ms=5000) => { time+=ms; return governor.update([]); };
  const second = () => governor.admission('light',[{load:'light'}]);
  return {governor, metrics, read, second, advance:ms=>time+=ms};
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
  assert.match(second(),/prioridade/);
  assert.match(governor.admission('light',[]),/prioridade/);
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
  assert.match(governor.admission('light',[]),/prioridade/);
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

// Opt in explicitly on Fedora. Use a disposable lock and no model, network or real accounts.
test('Fedora aplica limites nas duas unidades, respeita o escritor e recolhe a árvore cancelada',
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
    const exclusive=open('heavy');
    await assert.rejects(exclusive.ready,{locked:true});
    await exclusive.close();
    const box={env:{PATH:'/usr/bin:/bin'},args:['--ro-bind','/usr','/usr','--symlink','usr/bin','/bin',
      '--symlink','usr/lib64','/lib64','--symlink','usr/lib','/lib','--dev','/dev','--proc','/proc']};
    const launch=(host,command)=>host.request('launch',{box,command,input:''});
    assert.equal((await launch(a,['/usr/bin/echo','ok'])).stdout,'ok\n');
    const sleeper=assert.rejects(launch(b,['/usr/bin/sleep','25']));
    writer=spawn('/usr/bin/flock',['-x','-o',lock,'/bin/sh','-c','echo ready; read line']);
    const acquired=once(writer.stdout,'data');
    const stopped=once(writer,'close');
    for (let i=0;i<100 && !heavyRequested(lock);i++) await sleep(20);
    assert.equal(heavyRequested(lock),true);
    const lateReader=open();
    await assert.rejects(lateReader.ready,{locked:true});
    await lateReader.close();
    units[1].ctrl.abort();
    await Promise.all([sleeper,b.close()]);
    assert.equal(fs.existsSync(b.dir),false);
    assert.equal((await launch(a,['/usr/bin/echo','continua'])).code,0);
    await a.close();
    await acquired;
    assert.equal(heavyRequested(lock),true);
    const blocked=open();
    await assert.rejects(blocked.ready,{locked:true});
    await blocked.close();
    writer.stdin.end('\n');
    await stopped;
    assert.equal(heavyRequested(lock),false);
    const heavy=open('heavy');
    await heavy.ready;
    assert.equal(heavyRequested(lock),true);
    await heavy.close();
  });

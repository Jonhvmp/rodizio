import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { limits, suiteLock, validationCpu } from './resources.mjs';

const script=fileURLToPath(new URL('./unit-host.mjs',import.meta.url));
const deadline = (ms,fn) => setTimeout(fn,ms).unref();

// systemd owns the whole process tree. Only the trusted shim can see its bus.
// The request, sandbox environment and any tokens travel exclusively over stdin.
export function openUnit(load, signal, {lock=suiteLock(),parent='rodizio-fila.service',exclusive=false}={}) {
  const name='rodizio-etapa-'+randomBytes(10).toString('hex')+'.service';
  const cap=limits[load];
  fs.mkdirSync(path.dirname(lock),{recursive:true,mode:0o700});
  const properties=['MemoryMax='+cap.gib+'G','MemorySwapMax='+cap.swapMiB+'M','CPUQuota='+(exclusive ? validationCpu : cap.cpu)+'%',
    'TasksMax='+cap.tasks,'CPUWeight=20','IOWeight=20','Nice=10','OOMPolicy=kill','KillMode=control-group','UMask=0077',
    'TimeoutStopSec=5s','RuntimeMaxSec=100min',...(parent ? ['BindsTo='+parent,'After='+parent] : [])];
  // Heavy steps and test validations hold the heavy lock alone. Light steps share the machine without it,
  // so another session's test gate never waits for them.
  const locked=exclusive || load==='heavy' ? ['/usr/bin/flock',...(exclusive ? ['-w','1800'] : ['-n']),'-E','75','-o','-x',lock] : [];
  const proc=spawn('/usr/bin/systemd-run',['--user','--unit='+name,'--service-type=exec','--quiet','--wait',
    '--pipe','--collect','--expand-environment=no','--slice=app-rodizio.slice',...properties.map(p=>'--property='+p),
    '--',...locked,process.execPath,script,name,load,lock,exclusive?'exclusive':'normal'],{stdio:['pipe','pipe','pipe']});
  let pending, exited, error, closing=false, retryStop;
  const host={name};
  const stop=()=>{
    if (exited) return;
    execFile('/usr/bin/systemctl',['--user','stop','--no-block',name],{timeout:3000},()=>{});
  };
  const abort=()=>{
    if (exited) return;
    stop();
    // Cancellation may race registration on the user manager.
    retryStop ??= setInterval(stop,1000).unref();
  };
  const broken = message => Object.assign(new Error(message),{isolation:true});
  const receive=()=>new Promise((resolve,reject)=>{
    if (error || exited) return reject(error || broken('Unidade encerrada.'));
    if (pending) return reject(new Error('Operação concorrente na mesma unidade.'));
    pending={resolve,reject};
  });
  const ready=receive();
  const timer=deadline(exclusive ? 1815000 : 15000,()=>{
    error=broken('Tempo esgotado ao abrir a unidade isolada.');
    abort();
  });
  const done=new Promise(resolve=>{
    proc.on('error',()=>{ error=broken('Falha ao iniciar o systemd do usuário.'); });
    proc.on('close',code=>{
      clearTimeout(timer);
      clearInterval(retryStop);
      signal.removeEventListener('abort',abort);
      exited=true;
      if (!host.dir && code===75) error=Object.assign(new Error('A trava da suíte pesada está ocupada.'),{locked:true});
      if (!closing || code!==0) error ??= broken('A unidade isolada encerrou inesperadamente. Confira os limites e o registro da tentativa.');
      pending?.reject(error || broken('Resposta interrompida.'));
      resolve();
    });
  });
  proc.stderr.resume();
  proc.stdin.on('error',()=>{});
  createInterface({input:proc.stdout,terminal:false}).on('line',line=>{
    const waiter=pending;
    pending=null;
    try {
      const data=JSON.parse(line);
      if (data.error) waiter.reject(new Error(data.error));
      else waiter.resolve(data.result);
    } catch {
      error=broken('Resposta inválida da unidade isolada.');
      waiter?.reject(error);
      abort();
    }
  });
  signal.addEventListener('abort',abort,{once:true});
  if (signal.aborted) abort();
  host.ready=ready.then(dir=>{ clearTimeout(timer); host.dir=dir; });
  host.request=(op,data)=>{
    if (signal.aborted) throw signal.reason;
    if (closing || exited || pending) throw error || broken('Unidade indisponível.');
    const response=receive();
    proc.stdin.write(JSON.stringify({op,data})+'\n');
    return response;
  };
  host.close=async()=>{
    closing=true;
    proc.stdin.end();
    const force=deadline(6000,abort);
    await done;
    clearTimeout(force);
    if (error && !error.locked && !signal.aborted) throw error;
  };
  return host;
}

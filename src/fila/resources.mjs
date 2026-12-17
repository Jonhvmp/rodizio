import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const GiB = 1024 ** 3;
export const SAMPLE_MS = 5000;
// External tests consume sustained CPU, unlike short, interactive worker commands.
export const validationCpu = 45;
export const limits = {
  light: { gib:3, swapMiB:512, cpu:200, tasks:256 },
  heavy: { gib:9, swapMiB:1024, cpu:600, tasks:512 },
};
// Every memory rule follows the per-machine entry floor. The 10 GiB default keeps the original
// 6 GiB host reserve, 8 GiB of free swap, 12 GiB for a second step and the 4 GiB protection.
const memoryRules = floor => ({ floor, swap:floor-2, critical:0.4*floor, reserve:floor-4,
  parallel:floor-4+2*limits.light.gib });
const read = file => fs.readFileSync(file,'utf8').trim();
const required = text => {
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || !String(text).trim()) throw new Error('Métrica indisponível.');
  return n;
};

export const suiteLock = () => path.join(os.homedir(),'.cache','suite-pesada.lock');

// A waiting exclusive flock appears with "->". Detect it before another reader can enter.
// btrfs can report a different minor number for the subvolume. A collision only defers entry.
export function heavyRequested(lock = suiteLock()) {
  const stat = fs.statSync(lock,{throwIfNoEntry:false});
  if (!stat) return false;
  return read('/proc/locks').split('\n').some(row =>
    /\bFLOCK\s+ADVISORY\s+WRITE\s+/.test(row) && row.includes(':'+stat.ino+' '));
}

function temperature() {
  const root='/sys/class/hwmon';
  for (const dir of fs.readdirSync(root)) {
    const hw=path.join(root,dir);
    if (!['coretemp','k10temp'].includes(read(hw+'/name'))) continue;
    const inputs=fs.readdirSync(hw).filter(n=>/^temp\d+_input$/.test(n));
    const t=Math.max(...inputs.map(n=>required(read(path.join(hw,n)))/1000));
    if (t > 0 && t < 150) return t;
  }
  throw new Error('Sensor da CPU indisponível.');
}

export function hostMetrics(home) {
  const mem=read('/proc/meminfo');
  const gib=key=>required(mem.match(new RegExp('^'+key+':\\s+(\\d+) kB','m'))?.[1])*1024/GiB;
  const psi=resource=>required(read('/proc/pressure/'+resource).match(/^full avg10=([\d.]+)/m)?.[1]);
  const disk=fs.statfsSync(home);
  const [user,nice,sys,idle,wait,irq,soft,steal]=read('/proc/stat').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  return { available:gib('MemAvailable'), total:gib('MemTotal'), swapFree:gib('SwapFree'), swapTotal:gib('SwapTotal'),
    diskFree:required(disk.bavail*disk.bsize/GiB), temperature:temperature(), memoryPressure:psi('memory'),
    ioPressure:psi('io'), busy:user+nice+sys+irq+soft+steal, idle:idle+wait, heavyWaiting:heavyRequested() };
}

export function unitMetrics(dir, previous, now) {
  if (!dir) return;
  try {
    const cpuUS=required(read(dir+'/cpu.stat').match(/^usage_usec (\d+)/m)?.[1]);
    const cpu=previous && now>previous.time ? Math.max(0,(cpuUS-previous.cpuUS)/(10*(now-previous.time))) : 0;
    return { time:now,cpuUS,cpu,memory:required(read(dir+'/memory.current'))/GiB,
      peak:required(read(dir+'/memory.peak'))/GiB,swap:required(read(dir+'/memory.swap.current'))/GiB,
      tasks:required(read(dir+'/pids.current')) };
  } catch { return undefined; }
}

function pressure(m, limits = machineDefaults) {
  const memory = memoryRules(limits.memoria);
  if (m.available < memory.floor) return 'Menos de ' + memory.floor + ' GiB disponíveis.';
  if (m.swapFree < memory.swap) return 'Menos de ' + memory.swap + ' GiB de swap livre.';
  if (m.diskFree < 20) return 'Menos de 20 GiB livres no disco.';
  if (m.temperature > limits.temperatura) return 'Temperatura da CPU acima de ' + limits.temperatura + ' °C.';
  if (m.memoryPressure > 5) return 'Pressão de memória acima de 5%.';
  if (m.ioPressure > limits.disco) return 'Pressão de disco acima de ' + limits.disco + '%.';
  return '';
}

// Per-machine entry limits in maquina.json. The 95 °C protection stays fixed.
export const machineRanges = {
  memoria: { fallback:10, min:4, max:16, unit:' GiB', label:'Memória livre para começar uma etapa' },
  temperatura: { fallback:85, min:70, max:92, unit:' °C', label:'Temperatura' },
  disco: { fallback:10, min:5, max:50, unit:'%', label:'Pressão de disco' },
};
const machineDefaults = Object.fromEntries(Object.entries(machineRanges).map(([key, range]) => [key, range.fallback]));
const machineHint = 'Confira o maquina.json: use rodizio fila memoria (4 a 16), rodizio fila temperatura (70 a 92) e rodizio fila disco (5 a 50).';
const machineFile = home => path.join(home, 'maquina.json');

function savedMachine(home) {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(machineFile(home), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(machineHint);
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error(machineHint);
  return saved;
}

export function machineLimits(home) {
  const saved = savedMachine(home), limits = {};
  for (const [key, range] of Object.entries(machineRanges)) {
    const value = saved[key] ?? range.fallback;
    if (!Number.isInteger(value) || value < range.min || value > range.max) throw new Error(machineHint);
    limits[key] = value;
  }
  return limits;
}

export function setMachineLimit(home, key, text) {
  const range = machineRanges[key];
  if (!/^\d+$/.test(text ?? '') || Number(text) < range.min || Number(text) > range.max)
    throw new Error('Use um número inteiro de ' + range.min + ' a ' + range.max + '.');
  let saved;
  try { saved = savedMachine(home); } catch { saved = {}; }
  fs.mkdirSync(home, { recursive:true, mode:0o700 });
  const temp = machineFile(home) + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ ...saved, [key]:Number(text) }) + '\n', { mode:0o600 });
  fs.renameSync(temp, machineFile(home));
}

export class Governor {
  constructor(home, { sample=hostMetrics, clock=()=>performance.now() } = {}) {
    this.home=home;
    this.sample=sample;
    this.clock=clock;
    this.reason='Aguardando leitura do Fedora.';
  }

  update(active) {
    const now=this.clock();
    this.limited=false;
    if (this.time != null && now-this.time > 2*SAMPLE_MS) {
      this.stableSince=this.criticalSince=this.recoveringSince=this.coolSince=undefined;
      if (this.recovering) this.strictRecovery=true;
    }
    this.time=now;
    this.at=Date.now();
    for (const job of active) {
      job.metrics=unitMetrics(job.host?.dir, job.metrics, now);
      if (job.metrics) job.peak=Math.max(job.peak ?? 0,job.metrics.peak);
    }
    let m;
    try {
      m=this.sample(this.home);
      for (const key of ['available','swapFree','diskFree','temperature','memoryPressure','ioPressure','busy','idle'])
        required(m[key]);
    } catch {
      this.stableSince=this.criticalSince=this.recoveringSince=this.coolSince=undefined;
      if (this.recovering) this.strictRecovery=true;
      this.metrics=null;
      this.reason='Telemetria incompleta. Novas etapas aguardam leitura válida.';
      return;
    }
    const prev=this.metrics;
    const delta=prev ? m.busy+m.idle-prev.busy-prev.idle : 0;
    this.metrics={ ...m,cpu:delta>0 ? 100*(m.busy-prev.busy)/delta : null };
    let limits=machineDefaults, hint='';
    try { limits=machineLimits(this.home); }
    catch (error) { hint=error.message; }
    this.machine=limits;
    const top=limits.temperatura, memory=memoryRules(limits.memoria);
    const warning=hint || pressure(m,limits);
    if (warning || m.available < memory.parallel) this.stableSince=undefined;
    else this.stableSince ??= now;
    if (warning) {
      // Only an isolated thermal sample may qualify. Never shorten an existing
      // hold for pressure, invalid samples, repeated heat or a critical event.
      const brief = m.temperature>top && m.temperature<Math.min(top+5,95) && prev?.temperature<=top &&
        !pressure({...m,temperature:0},limits);
      if (!brief) this.strictRecovery=true;
      this.recovering=true;
      this.recoveringSince=this.coolSince=undefined;
    } else if (this.recovering) {
      this.recoveringSince ??= now;
      if (m.temperature<=top-5) this.coolSince ??= now;
      else this.coolSince=undefined;
      if (now-this.recoveringSince >= 120000) {
        this.recovering=this.strictRecovery=false;
      } else if (!this.strictRecovery && this.coolSince!=null && now-this.coolSince>=30000 &&
                 m.temperature<=top-10 && m.available>=memory.parallel) {
        this.limited=true;
      }
    }
    this.reason=warning || (this.recovering && !this.limited ? 'Aguardando 120 s de recuperação.' : '');
    const critical=m.available < memory.critical || m.temperature >= 95 || m.memoryPressure > 15;
    if (!critical) this.criticalSince=undefined;
    else this.criticalSince ??= now;
    if (!this.recovering) this.tripped=false;
    if (critical && !this.tripped && now-this.criticalSince >= 10000) {
      this.tripped=true;
      return 'Proteção do Fedora. ' + warning;
    }
  }

  admission(load, active) {
    if (!this.metrics || this.clock()-this.time > 2*SAMPLE_MS) return 'Aguardando telemetria atual do Fedora.';
    if (this.reason) return this.reason;
    const memory=memoryRules((this.machine ?? machineDefaults).memoria);
    const reserved=active.reduce((sum,j)=>sum+Math.max(0,limits[j.load].gib-(j.metrics?.memory ?? 0)),0);
    // Light steps no longer take the heavy lock. Next to a heavy load they enter only when the floor,
    // the reserves of the running steps and their own cap fit in the available memory.
    const spare=memory.floor+reserved+limits.light.gib;
    if (this.metrics.heavyWaiting && (load !== 'light' || this.metrics.available < spare))
      return 'Uma carga pesada tem prioridade na máquina.'+
        (load === 'light' ? ' Etapas leves seguem com '+Math.ceil(spare)+' GiB disponíveis.' : '');
    if (this.limited && (load !== 'light' || active.length))
      return 'Recuperação térmica. Aguarde 120 s para uma segunda etapa ou carga pesada.';
    const need=Math.max(active.length ? memory.parallel : 0, memory.reserve+reserved+limits[load].gib);
    if (this.metrics.available < need) return 'Aguardando '+Math.ceil(need)+' GiB disponíveis com as reservas.';
    if (active.length && (this.stableSince == null || this.clock()-this.stableSince < 60000))
      return 'Aguardando 60 s de estabilidade para a segunda etapa.';
    return '';
  }

  view() {
    return { at:this.at,metrics:this.metrics,reason:this.reason,limited:this.limited,stableSeconds:this.stableSince==null ? 0 :
      Math.floor((this.time-this.stableSince)/1000), limits };
  }
}

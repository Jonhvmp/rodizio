// Coordinator-side CLI only. Inputs come from the local operator, never a worker or HTTP action.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { eligible, autonomySummary } from './autonomy.mjs';
import { candidate, repositoryKey, verifyTree } from './workspace.mjs';
import { checkCopy } from './correction.mjs';
import { openUnit } from './unit.mjs';
import { Governor, SAMPLE_MS } from './resources.mjs';
import { relative, TEST_FILE } from './checkspec.mjs';

const digest = content => createHash('sha256').update(content).digest('hex');
const existing = file => {
  if (fs.realpathSync(file) !== file || !fs.statSync(file).isDirectory())
    throw new Error('Pasta de validação incompatível.');
  return file;
};

// Follow one approved step without holding a slot, an exclusive lock or any provider session.
// Never follow a different step after correction, cancellation or re-planning.
export async function waitForTarget({home,api,id,plan},delay=sleep) {
  const end = Date.now()+2*60*60*1000;
  while (Date.now()<end) {
    const state=await api();
    const b=state.batches.find(item=>item.id===id);
    const step=b?.steps.find(s=>s.status!=='done');
    if (!b?.approvedAt || state.paused || b.status==='cancelled' || !step || step.id!==plan.stepId ||
        b.base!==plan.base || b.revision!==plan.revision || b.correction?.revision ||
        !autonomySummary(home)?.automaticCorrections || !eligible(home,b,state.accounts))
      throw new Error('A espera terminou. O alvo ou a autorização mudou.');
    if (b.status==='needs_changes' && step.quality?.blocker==='external')
      return {...b.correction.target,checks:plan.checks};
    if (!['running','validation','queued','waiting'].includes(b.status))
      throw new Error('A etapa não requer estes testes.');
    await delay(10000);
  }
  throw new Error('Prazo de duas horas encerrado sem executar testes.');
}

export function passedCount(runner, result) {
  if (result.code!==0) return 0;
  // Bun prints its summary on stderr.
  const output=stripVTControlCharacters(runner==='bun' ? String(result.stdout ?? '')+'\n'+String(result.stderr ?? '') : result.stdout);
  const pattern=runner==='node' ? /^(?:#|ℹ) pass (\d+)\s*$/mu :
    runner==='vitest' ? /^\s*Tests\s+.*?\b(\d+) passed\b/m : runner==='bun' ? /^\s*(\d+) pass\b/m : /\b(\d+) passed\b/;
  return Number(output.match(pattern)?.[1] ?? 0);
}

export function validationTarget(home, state, id, plan) {
  if (state.resources?.reason) throw new Error('Proteção do Fedora. '+state.resources.reason);
  const b = state.batches.find(item => item.id === id);
  const target = b?.correction?.target;
  if (state.paused || b?.status !== 'needs_changes' || !b.approvedAt || b.correction?.revision ||
      !target || !['revision','snapshot','stepId','attempt'].every(k => target[k] === plan[k]) ||
      !autonomySummary(home)?.automaticCorrections || !eligible(home,b,state.accounts))
    throw new Error('A tentativa mudou, está pausada ou não admite validação automática.');
  const step = b.steps.find(s=>s.status!=='done');
  if (step?.id !== target.stepId || !step.quality?.checks || step.category === 'review' || step.prefer !== 'codex')
    throw new Error('É preciso uma entrega válida antes dos testes do coordenador.');
  return b;
}

// No shell, user home, Git directory, service credentials or network inside the test environment.
// Only targeted test files are accepted. Full builds, databases and VMs stay outside this runner.
function bunBinary() {
  const places = [...process.env.PATH.split(':').map(dir => path.join(dir,'bun')), path.join(os.homedir(),'.bun/bin/bun')];
  const found = places.find(file => path.isAbsolute(file) && fs.existsSync(file));
  if (!found) throw new Error('Bun ausente neste computador.');
  return fs.realpathSync(found);
}

// In a pnpm workspace a package's node_modules only holds links into the root store, and the workspace packages
// it imports resolve their own dependencies from their node_modules. Lists those other folders, as
// [source in the dependency checkout, path relative to the project root], for the package and its siblings.
function workspaceModules(deps, cwd) {
  if (!fs.existsSync(path.join(deps,'pnpm-workspace.yaml'))) return [];
  const own = path.normalize(path.join(cwd,'node_modules'));
  const found = [];
  const add = rel => {
    const target = path.normalize(path.join(rel,'node_modules'));
    const dir = path.join(deps,target);
    if (target !== own && fs.existsSync(path.join(deps,rel,'package.json')) && fs.existsSync(dir) &&
        fs.realpathSync(dir) === dir && fs.statSync(dir).isDirectory()) found.push([dir,target]);
  };
  const folders = rel => fs.readdirSync(path.join(deps,rel),{withFileTypes:true})
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map(e => path.join(rel,e.name));
  add('.');
  for (const first of folders('.')) {
    add(first);
    for (const second of folders(first)) add(second);
  }
  return found;
}

// Host paths of the approved dependencies of one check. Every box mounts them read-only.
export function dependencies(batch, check) {
  const {runner, cwd='.'} = check;
  const deps = check.dependencies ?? batch.project;
  if (repositoryKey(deps)!==repositoryKey(batch.project)) throw new Error('Dependências de outro repositório.');
  if (runner === 'pytest') {
    const venv = existing(path.join(deps,cwd,'.venv'));
    const runtime = path.dirname(path.dirname(fs.realpathSync(path.join(venv,'bin/python'))));
    const uv = path.join(os.homedir(),'.local/share/uv/python');
    const binds = [];
    if (runtime !== '/usr') {
      if (path.dirname(runtime)!==uv) throw new Error('Use Python do sistema ou do uv local.');
      // A venv created by uv may point at its stable minor-version symlink.
      const link=fs.readlinkSync(path.join(venv,'bin/python'));
      const alias=path.dirname(path.dirname(link));
      binds.push('--ro-bind',runtime,runtime);
      if (alias!==runtime && path.dirname(alias)===uv && fs.realpathSync(alias)===runtime)
        binds.push('--symlink',runtime,alias);
    }
    return {venv,binds};
  }
  if (runner === 'vitest')
    return {modules:existing(path.join(deps,cwd,'node_modules')),workspace:workspaceModules(deps,cwd)};
  if (runner === 'bun')
    return {modules:existing(path.join(deps,cwd,'node_modules')),workspace:workspaceModules(deps,cwd),bun:bunBinary()};
  return {};
}

// The worker sees the same dependencies in their usual places, so it can run the checks without a database.
export function workerMounts(batch, checks) {
  const args = [], seen = new Set();
  const add = (key, ...items) => { if (!seen.has(key)) { seen.add(key); args.push(...items); } };
  for (const check of checks ?? []) {
    let deps;
    try { deps = dependencies(batch, check); } catch { continue; }
    const work = path.join('/project', check.cwd ?? '.');
    if (deps.venv) {
      add(deps.binds.join('\0'), ...deps.binds);
      add(work+'/.venv', '--ro-bind', deps.venv, path.join(work,'.venv'));
    }
    if (deps.modules) add(work+'/node_modules', '--ro-bind', deps.modules, path.join(work,'node_modules'));
    if (deps.bun) add('bun', '--ro-bind', deps.bun, '/opt/bin/bun');
  }
  return args;
}

// The command each runner gets. The Rodízio also uses it to split a long list of tests into groups.
export function testCommand(runner, files) {
  if (runner === 'pytest') return ['/opt/venv/bin/python','-B','-m','pytest','-p','no:cacheprovider','-q',...files];
  if (runner === 'bun') return ['bun','test',...files];
  if (runner === 'vitest')
    return ['node','node_modules/vitest/vitest.mjs','run','--configLoader','runner','--cache=false','--maxWorkers=1',...files];
  return ['node','--test','--test-concurrency=1',...files];
}
export const commandFits = (cwd, runner, files) =>
  files.length <= 12 && cwd.length + testCommand(runner, files).join(' ').length <= 510;

export function testBox(batch, copy, check) {
  const {runner, cwd='.', files, pythonPath=[]} = check;
  if (!relative(cwd) || !Array.isArray(files) || !files.length || files.length>12 ||
      !files.every(f => relative(f) && TEST_FILE.test(f)) ||
      !Array.isArray(pythonPath) || !pythonPath.every(relative))
    throw new Error('Informe a pasta e os arquivos de testes dirigidos.');
  const work = path.join('/project',cwd);
  const root = existing(path.join(copy,cwd));
  for (const f of files) {
    const target = path.join(root,f.split('::')[0]);
    if (fs.realpathSync(target)!==target || !fs.statSync(target).isFile())
      throw new Error('Arquivo de teste fora da cópia.');
  }
  if (!['pytest','vitest','node','bun'].includes(runner)) throw new Error('Use pytest, vitest, node ou bun.');
  const deps = dependencies(batch, check);
  const args = ['--die-with-parent','--new-session','--unshare-all','--ro-bind','/usr','/usr',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/home/test',
    '--ro-bind',process.execPath,'/opt/bin/node','--overlay-src',copy,'--tmp-overlay','/project','--chdir',work];
  // Tests may write inside the project (temporary folders, fixtures); the overlay keeps those writes in memory, never in the copy.
  for (const lib of ['bin','sbin','lib','lib64']) args.push('--symlink','usr/'+lib,'/'+lib);
  for (const file of ['ld.so.cache','localtime','passwd','group','nsswitch.conf'])
    args.push('--ro-bind-try','/etc/'+file,'/etc/'+file);
  const env = { HOME:'/home/test',PATH:'/opt/bin:/usr/bin:/bin',LANG:'C.UTF-8',CI:'true',
    ENVIRONMENT:'test',TZ:'America/Sao_Paulo',AWS_EC2_METADATA_DISABLED:'true',AI_LIVE:'false' };
  if (runner === 'pytest') {
    args.push(...deps.binds,'--ro-bind',deps.venv,'/opt/venv');
    env.PYTHONPATH=pythonPath.map(p=>path.join('/project',p)).join(':');
  } else if (runner==='vitest' || runner==='bun') {
    // Create only the mount points in the copy before it becomes read-only. In a pnpm workspace the root store
    // and the node_modules of the other packages go in too, each at its own path.
    const mounts=[[deps.modules,path.join(cwd,'node_modules')],...deps.workspace];
    for (const [source,rel] of mounts) {
      if (rel!==mounts[0][1] && !fs.existsSync(path.join(copy,path.dirname(rel)))) continue;
      const mount=path.join(copy,rel);
      if (!fs.existsSync(mount)) fs.mkdirSync(mount,{mode:0o700});
      if (fs.readdirSync(existing(mount)).length) throw new Error('A pasta de dependências já contém arquivos na entrega.');
      args.push('--ro-bind',source,path.join('/project',rel));
    }
    if (runner==='bun') args.push('--ro-bind',deps.bun,'/opt/bin/bun');
  }
  const command=testCommand(runner,files);
  if (!commandFits(cwd,runner,files)) throw new Error('Divida os testes em grupos menores.');
  return {box:{args,env},command,input:''};
}

export async function validateDelivery({home,api,id,plan,unit=openUnit,governor=new Governor(home)}) {
  const {checks} = plan;
  if (!Array.isArray(checks) || !checks.length || checks.length>12)
    throw new Error('Informe entre uma e doze verificações locais.');
  const current = async () => validationTarget(home,await api(),id,plan);
  await current();
  const control = new AbortController();
  const host = unit('light',control.signal,{exclusive:true,parent:null});
  let timer;
  try {
    await host.ready;
    const sample = () => {
      const stop=governor.update([]);
      if (stop || !governor.metrics || governor.reason)
        control.abort(new Error('Validação interrompida. '+(stop || governor.reason || 'Telemetria indisponível.')));
    };
    sample();
    control.signal.throwIfAborted();
    timer=setInterval(sample,Math.min(2000,SAMPLE_MS)).unref();
    const b = await current();
    const root = path.join(home,'validacoes',id);
    fs.mkdirSync(root,{mode:0o700,recursive:true});
    const folder = fs.mkdtempSync(path.join(root,plan.stepId+'-'));
    const copy = path.join(folder,'codigo');
    const tests=[];
    try {
      const receipt = candidate(b,folder);
      for (const check of checks) {
        await current();
        sample();
        control.signal.throwIfAborted();
        const task = testBox(b,copy,check);
        const result = await host.request('launch',task);
        const log=JSON.stringify(result);
        const name=path.join(folder,String(tests.length+1)+'.json');
        fs.writeFileSync(name,log,{flag:'wx',mode:0o600});
        const count=passedCount(check.runner,result);
        if (!count) throw new Error('Teste falhou ou não houve casos aprovados. Cópia preservada. Confira '+name);
        tests.push('Em '+(check.cwd??'.')+', '+task.command.join(' ')+' retornou 0. Casos aprovados, '+count+'. SHA256 '+digest(log));
      }
      const latest=await current();
      checkCopy(latest);
      verifyTree(latest,receipt.commit,copy);
      const limitations=['Testes dirigidos sem rede, navegador, VM, produção ou suíte completa. Cada resultado cobre somente os caminhos listados.'];
      const report=JSON.stringify({id,base:b.base,target:b.correction.target,...receipt,tests,limitations},null,2);
      const file=path.join(folder,'relatorio.json');
      fs.writeFileSync(file,report,{flag:'wx',mode:0o600});
      control.signal.throwIfAborted();
      sample();
      control.signal.throwIfAborted();
      const validation={commit:receipt.commit,tests,limitations,reportSha256:digest(report)};
      const response=await api({action:'prepareCorrection',id,...b.correction.target,validation});
      return {...response,...receipt,file,tests};
    } finally {
      // Only the exported files are disposable. Reports and the exact Git ref remain available.
      fs.rmSync(copy,{recursive:true,force:true});
      fs.rmSync(path.join(folder,'index'),{force:true});
    }
  } catch (error) {
    throw control.signal.reason ?? error;
  } finally {
    clearInterval(timer);
    await host.close();
  }
}

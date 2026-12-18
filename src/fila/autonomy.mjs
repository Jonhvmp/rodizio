import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from '../util.mjs';
import { projectBase, registeredCheckout } from './workspace.mjs';
import { presets, OPUS } from './plan.mjs';

const settings = home => path.join(home, 'autonomia.json');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function identities(accounts) {
  const claude = accounts.find(a => a.provider === 'claude' && a.id === 'principal');
  const codex = accounts.find(a => a.provider === 'codex' && a.id === 'codex');
  if (!claude?.email || !codex?.email) return;
  return [claude.email, codex.email];
}

// Only the local CLI writes this file. A draft, correction or panel request cannot enable the policy.
export function configureAutonomy(home, args, state) {
  if (args[0] === 'desativar') {
    fs.rmSync(settings(home), { force:true });
    return;
  }
  if (args[0] === 'correcoes') {
    const p = policy(home);
    const accounts = identities(state.accounts);
    if (args.length !== 2 || !['automaticas','padrao'].includes(args[1]))
      throw new Error('Use rodizio autonomia correcoes automaticas ou padrao.');
    if (!p || !accounts || p.identity !== digest(accounts))
      throw new Error('Confira o alcance da autonomia e os logins autorizados antes de mudar as correções.');
    writeJsonAtomic(settings(home), { ...p, automaticCorrections:args[1] === 'automaticas' });
    return;
  }
  if (args[0] !== 'ativar' || args.length < 2)
    throw new Error('Use rodizio autonomia ativar /caminho/do/projeto [--lote ID] ou rodizio autonomia desativar.');
  const accounts = identities(state.accounts);
  if (!accounts) throw new Error('Confirme os logins das contas principal e codex.');
  const projects = [], lots = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--lote') {
      const id = args[++i];
      const b = state.batches.find(b => b.id === id);
      if (!b?.approvedAt || b.ergo || b.version !== 3 || ['cancelled','done'].includes(b.status))
        throw new Error('O lote adicional precisa estar aprovado, aberto e sem Ergo.');
      lots.push(id);
    } else {
      const root = fs.realpathSync(args[i]);
      projectBase(root);
      const dir = fs.statSync(path.join(root,'.git'));
      if (!dir.isDirectory()) throw new Error('Indique a raiz principal do projeto.');
      projects.push({ root, dev:dir.dev, ino:dir.ino });
    }
  }
  writeJsonAtomic(settings(home), { version:1, projects, lots, identity:digest(accounts) });
}

function policy(home) {
  try {
    const p = JSON.parse(fs.readFileSync(settings(home), 'utf8'));
    if (p?.version === 1 && Array.isArray(p.lots) && Array.isArray(p.projects) && p.identity)
      return p;
  } catch { /* Absent or invalid policy always leaves approval manual. */ }
}

export function autonomySummary(home) {
  const p = policy(home);
  if (!p) return;
  return { projects:p.projects.map(project => project?.root), lots:p.lots,
    automaticCorrections:p.automaticCorrections === true };
}

export function eligible(home, batch, accounts) {
  const p = policy(home);
  if (!p || batch.version !== 3 || batch.ergo || batch.manual || batch.profile !== 'principal' ||
      batch.codexProfile !== 'codex') return false;
  const ids = identities(accounts);
  if (!ids || p.identity !== digest(ids) || batch.codexIdentity !== ids[1] ||
      (batch.approvedAt && batch.identity !== ids[0])) return false;
  if (batch.steps.some(s => s.model !== presets[s.category]?.model || s.effort !== presets[s.category]?.effort)) return false;
  if (batch.critical || batch.steps.some(s => s.critical)) {
    const last = batch.steps.at(-1);
    if (last.category !== 'review' || last.model !== OPUS || last.mode !== 'read') return false;
  }
  try {
    if (projectBase(batch.project) !== batch.base) return false;
    return p.lots.includes(batch.id) || p.projects.some(({root,dev,ino}) => {
      const dir = fs.statSync(path.join(root,'.git'));
      return dir.dev === dev && dir.ino === ino && registeredCheckout(root,batch.project);
    });
  } catch { return false; }
}

// One routine retry per failed step. Allow a second only with a new external report.
export function mayRetry(batch, validation) {
  const step = batch.steps.find(s => s.status !== 'done');
  if (!step?.quality?.checks || step.status !== 'needs_changes') return false;
  const previous = step.log.filter(a => a.autoCorrection);
  if (previous.length >= 2) return false;
  if (!validation) return previous.length === 0 && step.quality.blocker === 'code' &&
    !step.log.at(-1)?.validationExpired && (step.mode === 'write' || step.category === 'review');
  return !previous.some(a => a.autoCorrection.reportSha256 === validation.reportSha256);
}

// A legacy attempt could have used valid evidence while still trying to edit or commit.
// Allow a single change of operation to read-only verification, never another edit.
export function historicalProof(batch) {
  const step = batch.steps.find(s => s.status !== 'done');
  if (step?.prefer !== 'codex' || step.status !== 'needs_changes' ||
      step.quality?.blocker || batch.correction || !step.quality?.checks) return;
  const prior = step.log?.findLast(a => a.validation || a.validationExpired);
  const proof = prior?.validation;
  if (proof && !prior.validationExpired && !prior.verification && proof.stepId === step.id &&
      proof.batchId === batch.id && proof.snapshot === batch.snapshot &&
      !step.log.some(a => a.verification && a.validation?.reportSha256 === proof.reportSha256))
    return proof;
}

export function automaticCorrection(batch) {
  const step = batch.steps.find(s => s.status !== 'done');
  const last = step?.log?.at(-1);
  const checks = step?.quality?.checks;
  if (step?.status !== 'needs_changes' || last?.verdict !== 'changes' || last.autoCorrection ||
      !batch.snapshot || !Array.isArray(checks) || checks.length !== step.criteria.length ||
      !checks.every(c => typeof c?.ok === 'boolean')) return;
  const fresh = batch.correction?.validation;
  if (fresh) {
    if (step.log.some(a => a.autoCorrection?.reportSha256 === fresh.reportSha256 ||
        a.validation?.reportSha256 === fresh.reportSha256 || a.failedValidation?.reportSha256 === fresh.reportSha256))
      return { wait:'Este relatório já foi utilizado. Aguardando novos testes da cópia.' };
  } else if (last.validationExpired) {
    return { wait:'A cópia mudou desde os testes. Aguardando um relatório da versão atual.' };
  }
  const validation = fresh ?? historicalProof(batch);
  if (!validation) {
    if (step.quality.blocker === 'external')
      return { wait:'Validação externa necessária. Aguardando testes da versão atual, sem repetir a edição.' };
    if (step.quality.blocker !== 'code' || (step.mode !== 'write' && step.category !== 'review'))
      return { wait:'Sem correção específica na cópia. Aguardando evidências novas do coordenador.' };
  }
  // Changes in wording or check flags are not progress on the same tree.
  const verify = validation && !validation.failed;
  const fingerprint = digest([batch.snapshot, verify ? 'verify' : 'repair', verify ? validation.reportSha256 : undefined]);
  const retries = step.log.filter(a => a.autoCorrection?.fingerprint);
  if (retries.some(a => a.autoCorrection.fingerprint === fingerprint))
    return { wait:'Mesma cópia e nenhuma evidência nova. Aguardando novos testes para retomar automaticamente.' };
  const lastProof = retries.findLastIndex(a => a.autoCorrection.newReport);
  if (!validation && retries.length - (lastProof + 1) >= 3)
    return { wait:'Três correções sem relatório novo. Aguardando novos testes da cópia.' };
  return { validation, fingerprint, newReport:!!validation };
}

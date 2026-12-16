import { createHash } from 'node:crypto';
import { eligible } from './autonomy.mjs';
import { loadOf, OPUS, dispatch, selectedCodex, gcpSlot, usesGcp } from './plan.mjs';

const normalized = account => account?.email?.trim().toLowerCase();
const digest = value => createHash('sha256').update(value).digest('hex');

// Only the local command can bind accounts. A login change invalidates the pool.
export function bindPool(accounts, id) {
  const first = normalized(selectedCodex(accounts, {}));
  const other = normalized(selectedCodex(accounts, { codexProfile:id }));
  if (!/^codex:[a-z0-9][a-z0-9_-]{0,39}$/.test(id) || !first || !other || first === other)
    throw new Error('Confirme duas contas Codex diferentes antes de ativar a distribuição.');
  return { id, identity:digest(JSON.stringify([first,other])) };
}

function poolMatches(accounts, pool) {
  try { return pool && pool.identity === bindPool(accounts, pool.id).identity; }
  catch { return false; }
}

export function chooseAccount(home, data, accounts, batch, step, active, primary) {
  const choices = [{ ...primary, codexProfile:batch.codexProfile ?? 'codex' }];
  if ((!primary.agent || active.length) && data.parallel && batch.version === 3 && step.model !== OPUS && !batch.ergo && !usesGcp(batch) &&
      poolMatches(accounts, data.pool) && eligible(home, batch, accounts)) {
    const codexProfile = data.pool.id;
    choices.push({ ...dispatch(accounts, { ...batch, codexProfile }, step, false), codexProfile });
  }
  let busy = false;
  for (const { agent, codexProfile } of choices) {
    if (!agent) continue;
    const profile = agent === 'codex' ? codexProfile : agent === 'claude' ? batch.profile : agent === 'gcp' ? gcpSlot(batch, step) : 'ergo';
    const identity = normalized(accounts.find(a => a.id === profile && a.provider === agent));
    if (active.some(job => job.profile === profile ||
        (job.agent === agent && (!identity || !job.identity || job.identity === identity)))) {
      busy = true;
      continue;
    }
    return { agent, profile, identity };
  }
  return busy ? { blocked:'Conta autorizada em uso por outra etapa.' } : primary;
}

// An approved plan can only refer to previously approved plans. No cycles are possible.
export function checkDependencies(steps, batches) {
  for (const step of steps) for (const id of step.dependsOn ?? []) {
    if (!batches.some(b => b.id === id && b.approvedAt && b.status !== 'cancelled'))
      throw new Error('Dependência desconhecida, cancelada ou ainda sem aprovação. Confira o lote ' + id + '.');
  }
}

export function conflict(active, repo, mode, load) {
  if (active.length && (load === 'heavy' || active.some(job => job.load === 'heavy')))
    return 'A carga pesada precisa da máquina livre.';
  if (active.some(job => job.repo === repo && (mode !== 'read' || (!job.verification && job.step.mode !== 'read'))))
    return 'Mesmo repositório. Somente duas leituras podem coincidir.';
  return '';
}

// Migrate only resource metadata. A stale or malformed list changes nothing.
export function classify(data, items) {
  if (!Array.isArray(items) || !items.length) throw new Error('Informe as etapas a classificar.');
  const seen = new Set();
  const updates = items.map(({id,revision,stepId,load}) => {
    const batch = data.batches.find(b => b.id === id);
    const step = batch?.steps.find(s => s.id === stepId);
    if (!batch?.approvedAt || batch.version !== 3 || batch.revision !== revision || seen.has(stepId) ||
        !['queued','waiting','review','paused','needs_changes'].includes(batch.status) ||
        !step || step.category === 'review' || step.status === 'done' || !['light','heavy','split'].includes(load) ||
        (load==='split' && (step.mode!=='write' || step.prefer!=='codex')) ||
        (step.externalChecks && load!=='split' && step.attempts))
      throw new Error('Confira a revisão do lote e a etapa pendente. ' + stepId);
    seen.add(stepId);
    const externalChecks = load==='split';
    return {step,externalChecks,load:loadOf({...step,load,externalChecks})};
  });
  for (const {step,load,externalChecks} of updates) {
    step.load = load;
    if (externalChecks) step.externalChecks = true;
    else delete step.externalChecks;
  }
  return updates.filter(u => u.load === 'light').length;
}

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

// The Opus pool is a second Claude login next to the principal. Same rules: local command, and a login change invalidates it.
export function bindOpus(accounts, id) {
  const claude = profile => normalized(accounts.find(a => a.provider === 'claude' && a.id === profile));
  const first = claude('principal'), other = claude(id);
  if (!first || !other || first === other)
    throw new Error('Confirme duas contas Claude diferentes antes de ligar o Opus na segunda conta.');
  return { id, identity:digest(JSON.stringify([first,other])) };
}

// Several Opus accounts are tried in the order given. Each one is bound to the principal on its own, so a login change
// stops only that account; two accounts with the same login would be one seat counted twice.
export function bindOpusList(accounts, ids) {
  const logins = ids.map(id => normalized(accounts.find(a => a.provider === 'claude' && a.id === id)));
  if (!ids.length || new Set(logins).size !== ids.length)
    throw new Error('Confirme contas Claude diferentes antes de ligar o Opus nelas.');
  return ids.map(id => bindOpus(accounts, id));
}

// A single binding may be stored as an object, the shape bindOpus returns, instead of a list.
export const opusPools = data => [].concat(data.opusPool ?? []);

export const names = ids => ids.length < 2 ? ids.join('') : ids.slice(0, -1).join(', ') + ' e ' + ids.at(-1);

export const stoppedNote = ids => ids.length === 1 ? 'Conta de apoio ' + ids[0] + ' parada.' : 'Contas de apoio ' + names(ids) + ' paradas.';

function poolMatches(accounts, pool, bind = bindPool) {
  try { return pool && pool.identity === bind(accounts, pool.id).identity; }
  catch { return false; }
}

// Why a bound Opus account no longer counts, or '' while both logins are the ones bound.
export function opusBlocked(accounts, pool) {
  return pool && !poolMatches(accounts, pool, bindOpus) ? 'O login de uma das contas mudou ou saiu desde o vínculo.' : '';
}

export function chooseAccount(home, data, accounts, batch, step, active, primary) {
  const own = { profile:batch.profile, codexProfile:batch.codexProfile ?? 'codex' };
  const choices = [{ ...primary, ...own }];
  // A second account only enters when the batch's own account is not ready (over the dispatch limit, without a valid
  // reading or blocked by the meter) or is taken by another step.
  const spare = (!primary.agent || active.length) && batch.version === 3 && !batch.ergo && !usesGcp(batch);
  if (spare && data.parallel && step.model !== OPUS && poolMatches(accounts, data.pool) && eligible(home, batch, accounts)) {
    const codexProfile = data.pool.id;
    choices.push({ ...dispatch(accounts, { ...batch, codexProfile }, step, false), ...own, codexProfile });
  }
  const pools = opusPools(data);
  const opus = spare && step.model === OPUS && pools.length > 0 && eligible(home, batch, accounts);
  const stopped = opus ? pools.filter(pool => opusBlocked(accounts, pool)) : [];
  if (opus) for (const pool of pools) {
    const profile = pool.id;
    if (!stopped.includes(pool)) choices.push({ ...dispatch(accounts, { ...batch, profile }, step, false), ...own, profile });
  }
  let busy = false;
  for (const { agent, profile:claude, codexProfile } of choices) {
    if (!agent) continue;
    const profile = agent === 'codex' ? codexProfile : agent === 'claude' ? claude : agent === 'gcp' ? gcpSlot(batch, step) : 'ergo';
    const identity = normalized(accounts.find(a => a.id === profile && a.provider === agent));
    if (active.some(job => job.profile === profile ||
        (job.agent === agent && (!identity || !job.identity || job.identity === identity)))) {
      busy = true;
      continue;
    }
    return { agent, profile, identity };
  }
  // The panel shows no binding, so the wait itself says which bound account is not helping.
  const ids = stopped.map(pool => pool.id);
  const note = !ids.length ? '' : ' ' + stoppedNote(ids) + ' ' + opusBlocked(accounts, stopped[0]);
  if (busy) return { blocked:'Conta autorizada em uso por outra etapa.' + note };
  return ids.length ? { ...primary, reason:primary.reason.replace(/\.$/, '') + '.' + note } : primary;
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

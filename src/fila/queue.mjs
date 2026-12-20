import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { RESERVATION_USD } from './ergo-ledger.mjs';
import { ERGO_MODEL } from './ergo.mjs';
import { assess, MISSING_TESTS, sameModel } from './quality.mjs';
import { runChecks } from './checks.mjs';
import { declaredChecks, manualItems, failureKey } from './checkspec.mjs';
import { execute as launchBox } from './workers.mjs';
import { dispatch, selectedCodex, plan, presets, performance, allowsErgo, loadOf, gcpModel, usesGcp } from './plan.mjs';
import { writeJsonAtomic } from '../util.mjs';
import { projectBase, checkout, inspect, repositoryKey, deliver } from './workspace.mjs';
import { bindOpusList, bindPool, chooseAccount, checkDependencies, classify, conflict, names, opusBlocked, opusPools }
  from './schedule.mjs';
import { checkCopy, prepareCorrection, previousResult, suggestion } from './correction.mjs';
import { autonomySummary, eligible, mayRetry, automaticCorrection, historicalProof } from './autonomy.mjs';

const uid = () => randomBytes(8).toString('hex');
const digest = content => createHash('sha256').update(content).digest('hex');
const addUsage = (a, b) => !a ? b : !b ? a : { input:a.input + b.input, output:a.output + b.output };
// A Codex edit step whose result the Rodízio tests itself before accepting it.
const selfChecked = (batch, step) => batch.version === 3 && step.mode === 'write' &&
  step.prefer === 'codex' && step.checks?.length > 0;

function correctionPrompt(failure, round) {
  const lines = ['Correção ' + round + ' desta mesma etapa, na mesma cópia e com o mesmo pedido.'];
  if (failure.kind === 'checks') {
    lines.push('As verificações declaradas falharam quando o Rodízio as rodou com as dependências do projeto:');
    for (const f of failure.failed) lines.push('--- ' + f.name + ' (código ' + (f.code ?? 'sem execução') + ')\n' + String(f.tail).slice(-2500));
    lines.push('Corrija a causa dentro do pedido. Não apague, não pule e não enfraqueça testes.');
  } else {
    lines.push('O relatório anterior não foi aceito: ' + failure.reason);
    if (failure.pending.length) lines.push('Pendências registradas: ' + JSON.stringify(failure.pending));
    if (failure.failedChecks.length) lines.push('Critérios sem evidência: ' + JSON.stringify(failure.failedChecks));
    lines.push('Resolva o que pertence a esta etapa. As verificações declaradas e os itens manuais do plano não entram em pending. Se um impedimento for real, mantenha-o com o motivo.');
  }
  lines.push('Depois, devolva de novo apenas o objeto JSON no mesmo formato da primeira resposta, com uma entrada em checks por critério, na mesma ordem: {"summary":"","checks":[{"ok":true,"evidence":""}],"decisions":[],"files":[],"tests":[],"pending":[]}');
  return lines.join('\n').slice(0, 14000);
}
const choices = ['codex', 'claude'];

function verificationOnly(batch, step) {
  const v = batch.validation;
  if (!v || step.mode !== 'write' || step.prefer !== 'codex' ||
      v.stepId !== step.id || v.batchId !== batch.id || v.snapshot !== batch.snapshot) return false;
  // Keep read-only mode through a quota wait, lock race or protection stop.
  const source = step.log?.findLast(a => a.verdict === 'changes');
  return Boolean(v.reportSha256 && source?.autoCorrection?.reportSha256 === v.reportSha256);
}

function field(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
    throw new Error('Confira ' + label + ' (até ' + max + ' caracteres).');
  return value.trim();
}

function gptProfile(meters, id = 'codex') {
  const account = selectedCodex(meters.view(), { codexProfile: id });
  if (!account || (id !== 'codex' && (!/^(codex|gcp):/.test(id) || !account.email)))
    throw new Error('Confira o login da conta GPT selecionada.');
  return { codexProfile: account.id, codexIdentity: account.email };
}

function preference(value) {
  if (!choices.includes(value)) throw new Error('Escolha Claude ou Codex.');
  return value;
}

export function route(accounts, batch, step, enabled, exclude) {
  if (batch.version === 3) return dispatch(accounts, batch, step, enabled);
  const claude = accounts.find(a => a.id === batch.profile && a.provider === 'claude');
  const codex = selectedCodex(accounts, batch);
  const order = step.prefer === 'claude' ? [claude, codex] : [codex, claude];
  const available = order.find(a => a?.state === 'ready' && a.provider !== exclude);
  if (available) return { agent: available.provider };
  if (!order.every(a => a?.state === 'limit'))
    return { reason: 'Falta confirmar a cota ou o login de uma assinatura. Ergo bloqueado.' };
  if (allowsErgo(step) && batch.ergo && enabled && exclude !== 'ergo') return { agent: 'ergo' };
  return { reason: 'As duas assinaturas atingiram a reserva. Aguardando renovação.' };
}

// The commit message doubles as the pull request description: title, origin and each accepted step.
function deliveryMessage(batch) {
  const lines = [batch.title, '', 'Entrega do lote ' + batch.id + ' do Rodízio, sobre ' + batch.base.slice(0, 12) + '.'];
  for (const step of batch.steps)
    if (step.status === 'done' && step.result) lines.push('', step.title, String(step.result).slice(0, 1500));
  lines.push('', 'Cópia e relatórios em ' + path.dirname(batch.dir) + '.');
  return lines.join('\n');
}

export class Queue {
  constructor({ home, meters, ledger, refresh, run, governor, unitFactory, notify = () => {}, onBatch = () => {}, canUseErgo = () => true,
    checkRunner = runChecks, unitGrace = 10_000 }) {
    Object.assign(this, { home, meters, ledger, refresh, run, governor, unitFactory, notify, onBatch, canUseErgo, checkRunner, unitGrace });
    this.jobs = new Map();
    this.waiting = new Map();
    this.file = path.join(home, 'queue.json');
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { paused: false, enabled: true, batches: [], events: [] };
    // Only an orderly protection stop can schedule a guarded integrity check.
    for (const batch of this.data.batches) {
      if (batch.recheck && this.governor) this.governor.recovering = true;
      if (!['running','validation'].includes(batch.status)) continue;
      const step = batch.steps.find(s => ['running','validation'].includes(s.status));
      if (step) step.status = 'paused';
      if (this.data.parallel) this.data.serialBy = 'reinicio';
      this.data.parallel = false;
      this.transition(batch, 'paused', 'O serviço reiniciou. Confira a cópia e os relatórios antes de retomar.');
    }
  }

  save() { writeJsonAtomic(this.file, this.data); }

  get active() { return this.jobs.size > 0; }
  get limit() { return this.data.parallel ? 2 : 1; }

  sample() {
    const active = [...this.jobs.values()];
    const reason = this.governor?.update(active);
    // A protection or a restart only suspends the owner's automatic mode until the machine recovers.
    if (!reason && this.data.serialBy && this.governor?.metrics && !this.governor.reason) {
      this.data.parallel = true;
      delete this.data.serialBy;
      this.event('Modo automático de volta depois da recuperação da máquina.');
    }
    if (!reason || !active.length) return;
    const job = active.at(-1);
    if (this.data.parallel) this.data.serialBy = 'protecao';
    this.data.parallel = false;
    job.safety = reason;
    job.controller.abort();
    this.event(reason + ' Retorno ao modo serial. Interrompendo apenas ' + job.batch.title + '.');
  }

  async shutdown() {
    this.closing = true;
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.allSettled([...this.jobs.values()].map(j => j.task));
    while (this.busy) await new Promise(resolve => setTimeout(resolve, 50));
  }

  resources() {
    const { parallel, pool, paused, batches } = this.data;
    const pools = opusPools(this.data);
    // Each view lists the profile folders on disk, so one reading serves every bound account.
    const accounts = pools.length ? this.meters.view() : [];
    const stopped = Object.fromEntries(pools.map(p => [p.id, opusBlocked(accounts, p)]).filter(([, why]) => why));
    const jobs = [...this.jobs.values()];
    const telemetry = this.governor?.view();
    // The same live admission decision drives the panel and the CLI, even between ticks.
    if (telemetry && !telemetry.reason && parallel && !paused && jobs.length === 1 && jobs[0].load === 'light') {
      const hold = this.governor.admission('light', jobs);
      if (hold) telemetry.reason = 'Segunda vaga · ' + hold;
    }
    const recent = batches.flatMap(b => b.steps.flatMap(s => (s.log ?? [])
      .filter(a => a.endedAt && a.load)
      .map(({ at, endedAt, profile, load, verdict, peak }) =>
        ({ id:b.id, title:s.title, at, endedAt, profile, load, verdict, peak }))))
      .sort((a,b) => b.endedAt - a.endedAt).slice(0,8);
    return { ...telemetry, mode:parallel ? 'automatico' : 'serial', limit:this.limit,
      paused, secondary:pool?.id, opus:pools.length ? pools.map(p => p.id) : undefined,
      opusBlocked:Object.keys(stopped).length ? stopped : undefined, recent,
      active:jobs.map(({batch,step,load,at,host,profile,metrics}) => ({
        id:batch.id, title:batch.title, step:step.title, model:step.model, profile, load, at, unit:host?.name, metrics,
      })) };
  }

  event(message) {
    this.data.events.unshift({ at: Date.now(), message });
    this.data.events.length = Math.min(300, this.data.events.length);
    this.save();
  }

  transition(batch, status, reason = '') {
    if (status === 'done' && !reason) reason = this.#deliver(batch);
    if (batch.status === status && batch.reason === reason) return;
    delete batch.pausedBy;
    batch.status = status;
    batch.reason = reason;
    const labels = { validation: 'Validando', review: 'Aguardando revisão do Opus', needs_changes: 'Correção necessária', waiting: 'Aguardando', paused: 'Pausado', done: 'Concluído', cancelled: 'Cancelado', queued: 'Na fila' };
    if (batch.evidenceWait) labels.needs_changes = 'Aguardando testes';
    this.event(batch.title + ' · ' + (labels[status] ?? status) + (reason ? ' · ' + reason : ''));
    this.onBatch(batch);
    if (['waiting', 'paused', 'done','needs_changes'].includes(status)) this.notify(labels[status], batch.title + ' ' + reason);
  }

  // A finished lot with edits lands as a local branch of the project. A failure never undoes the conclusion.
  #deliver(batch) {
    if (!batch.steps.some(s => s.mode === 'write')) return '';
    try {
      batch.delivery = deliver(batch, deliveryMessage(batch));
      return 'Branch ' + batch.delivery.branch + ' pronto no projeto.';
    } catch (error) {
      batch.delivery = { ...batch.delivery, error:error.message.slice(0, 300), at:Date.now() };
      return 'Entrega sem branch. ' + batch.delivery.error;
    }
  }

references() {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.home,'referencias.json'),'utf8'));
      if (!Array.isArray(data)) return [];
      return data.filter(x => typeof x?.id === 'string' && typeof x.title === 'string' &&
        Array.isArray(x.criteria) && x.criteria.every(c => typeof c === 'string'))
        .map(({id,title,criteria,source})=>({id,title,criteria,source}));
    } catch { return []; }
  }

  view() {
    const { paused, enabled, batches, events } = this.data;
    const autonomy = autonomySummary(this.home);
    const feedback = { count: 0, firstPass: 0, minutes: 0, omissions: 0 };
    for (const b of batches) if (b.feedback) {
      feedback.count++;
      if (b.feedback.firstPass) feedback.firstPass++;
      feedback.minutes += b.feedback.minutes;
      feedback.omissions += b.feedback.omissions;
    }
    return { resources:this.resources(), autonomy, references: this.references(), feedback, presets, performance: performance(batches), paused, accounts: this.meters.view(), events, ergo: { ...this.ledger.summary(), enabled },
      batches: batches.map(b => {
        const { batchSpent, batchReserved } = this.ledger.summary(b.id);
        const view = { ...b, spent: batchSpent, reserved: batchReserved,
          steps:b.steps.map(s => verificationOnly(b,s)
            ? { ...s, verification:true, load:'light' } : { ...s, load:loadOf(s) }) };
        if (!autonomy?.automaticCorrections || b.status !== 'needs_changes') delete view.evidenceWait;
        if (['queued','waiting','review'].includes(b.status)) {
          view.waitReason = this.waiting.get(b.id) ||
            (this.jobs.size >= this.limit && !b.reason ? 'Aguardando uma vaga na fila.' : undefined);
        }
        if (b.status === 'needs_changes') {
          const step = b.steps.find(s => s.status !== 'done');
          view.correction = { ...(b.correction ?? suggestion(b)), target:{
            revision:b.revision, snapshot:b.snapshot, stepId:step.id, attempt:step.attempts } };
        }
        return view;
      }) };
  }

  draft(input, local = false) {
    const title = field(input.title, 140, 'o nome do lote');
    const project = fs.realpathSync(field(input.project, 4096, 'a raiz do repositório'));
    const base = projectBase(project);
    const profile = field(input.profile ?? 'principal', 40, 'o perfil');
    this.meters.profileDir(profile);
    const gpt = gptProfile(this.meters, input.codexProfile);
    const id = uid();
    const proposal = plan(input);
    checkDependencies(proposal.steps, this.data.batches);
    const batch = { id, project, title, profile, ...gpt, ...proposal, status:'draft', reason:'', base,
      manual:input.manual === true, createdAt: Date.now() };
    this.data.batches.unshift(batch);
    if (local && !input.ergo && !usesGcp(batch) && eligible(this.home, batch, this.meters.view())) {
      batch.autoApprovedAt = Date.now();
      try {
        this.action({ action:'approve', id, revision:batch.revision, profile, codexProfile:gpt.codexProfile,
          preferences:batch.steps.map(s => s.prefer), ergo:false });
      } catch (error) {
        if (batch.status !== 'draft') throw error;
        delete batch.autoApprovedAt;
        this.event(title + ' · A conferência automática falhou. Revise o rascunho.');
        return { id, revision:batch.revision };
      }
      return { id, revision:batch.revision, automatic:true };
    }
    this.event(title + ' · Rascunho aguardando aprovação.');
    this.onBatch(this.data.batches[0]);
    return { id, revision: proposal.revision };
  }

  #restart(batch, input, automatic, label) {
    const stopped = batch.steps.findIndex(s => s.status !== 'done');
    const index = batch.steps.findIndex(s => s.id === input.stepId);
    if (index < 0 || index > stopped || input.revision !== batch.revision) throw new Error('Confira a etapa para correção.');
    if (batch.correction && input.correctionRevision !== batch.correction.revision)
      throw new Error('A correção mudou. Recarregue o painel e confira as evidências.');
    const validation = automatic?.validation ?? batch.correction?.validation;
    if (validation?.failed && (index !== stopped || validation.stepId !== input.stepId))
      throw new Error('A falha externa pertence a outra etapa.');
    checkCopy(batch, validation);
    const previous = previousResult(batch.steps[stopped]);
    const feedback = field(input.feedback,4000,'o pedido de correção');
    const source = batch.steps[stopped];
    if (validation?.failed) {
      source.log.at(-1).failedValidation = validation;
      source.retest = true;
    }
    const failure = source.log?.findLast(a=>a.failedValidation)?.failedValidation;
    if (failure && index === stopped) previous.failedValidation = failure;
    if (automatic) {
      const log = batch.steps[stopped].log.at(-1);
      log.autoCorrection = { at:Date.now(), stepId:input.stepId, reportSha256:validation?.reportSha256 };
      if (automatic.fingerprint) Object.assign(log.autoCorrection, {
        fingerprint:automatic.fingerprint, newReport:automatic.newReport,
      });
      if (batch.correction) previous.agentSuggestion = batch.correction.feedback;
    }
    for (const s of batch.steps.slice(index)) {
      if (s.mode === 'write' && s.log?.some(a => a.validation || a.validationExpired)) s.retest = true;
      s.status = 'pending';
      delete s.quality;
      delete s.cooldown;
      delete s.recovery;
      delete s.result;
      delete s.report;
      delete s.feedback;
      delete s.previous;
    }
    batch.steps[index].feedback = feedback;
    batch.steps[index].previous = previous;
    batch.validation = validation?.failed ? undefined : validation;
    delete batch.evidenceWait;
    delete batch.correction;
    batch.revision = uid();
    const reason = automatic ? 'Correção automática a partir de ' : 'Correção aprovada a partir de ';
    this.transition(batch,'queued',verificationOnly(batch,batch.steps[index])
      ? 'Conferência dos testes externos em leitura.' : label ?? reason + batch.steps[index].title);
  }

  #resume(batch, reason) {
    const step = batch.steps.find(s => s.status !== 'done');
    if (!step) throw new Error('Todas as etapas terminaram.');
    if (batch.dir) {
      const snapshot = inspect(batch.dir);
      if (snapshot.conflict || ((step.category === 'review' || batch.validation) && batch.snapshot !== snapshot.hash))
        throw new Error('Revisão exige uma cópia intacta. Faça um novo lote.');
      batch.snapshot = snapshot.hash;
    }
    step.status = 'pending';
    step.recovery = false;
    delete batch.recheck;
    delete step.cooldown;
    this.transition(batch, 'queued', reason);
  }

  // What the agent did without the owner's click, for the approval card. The 20 newest entries.
  #remember(batch, action, reason) {
    const log = this.data.agentLog ??= [];
    log.push({ at:Date.now(), id:batch.id, title:batch.title, action, reason });
    if (log.length > 20) log.splice(0, log.length - 20);
  }

  #autoCorrect(batch) {
    if (!batch.approvedAt || !eligible(this.home, batch, this.meters.view())) return false;
    const plan = autonomySummary(this.home)?.automaticCorrections
      ? automaticCorrection(batch) : mayRetry(batch, batch.correction?.validation) && {};
    if (!plan) return false;
    if (plan.wait) {
      if (!batch.evidenceWait) checkCopy(batch);
      batch.evidenceWait = plan.wait;
      return false;
    }
    // A prepared message remains supporting data. Use only the fixed retry instruction.
    const draft = suggestion(batch);
    const tested = plan.validation ?? batch.correction?.validation;
    if (tested) draft.stepId = tested.stepId;
    this.#restart(batch, { ...draft, revision:batch.revision,
      correctionRevision:batch.correction?.revision }, plan);
    return true;
  }

  // Declared checks close the loop inside one attempt: report, Rodízio tests, then the same Codex session fixes.
  async #converge({ job, batch, step, effective, agent, out, codexHome, attempt, verify, result }) {
    const signal = job.controller.signal;
    const launch = job.host ? (box, command, input) => job.host.request('launch', { box, command, input }) : launchBox;
    const keys = new Set();
    let current = result, usage = result.usage, last;
    attempt.rounds = [];
    for (let round = 0; ; round++) {
      if (!current.ok) return current;
      if (current.confirmedModel && !sameModel(current.confirmedModel, current.requestedModel ?? step.model) && agent !== 'ergo') return current;
      const quality = assess(step, current);
      const snapshot = (await verify()).hash;
      signal.throwIfAborted();
      let failure;
      if (quality.pass || quality.reason === MISSING_TESTS) {
        // An unchanged tree after a failed run gives the same result. Do not spend another test run on it.
        if (last?.kind === 'checks' && last.snapshot === snapshot) failure = last;
        else {
          const dir = round ? path.join(out, 'rodada-' + round) : out;
          const checks = await this.checkRunner({ batch, step, checks:step.checks, out:dir, launch, signal });
          signal.throwIfAborted();
          if (checks.ok) {
            attempt.rounds.push({ kind:'checks', ok:true, at:Date.now(), snapshot });
            return { ...current, usage, rodizio:{ ok:true, tests:checks.tests, snapshot } };
          }
          const failed = checks.failed.slice(0, 12);
          failure = { kind:'checks', snapshot, failed, key:digest(JSON.stringify(['checks', snapshot, failureKey(failed)])) };
        }
      } else {
        failure = { kind:'report', snapshot, reason:quality.reason, pending:(quality.pending ?? []).slice(0, 15),
          failedChecks:(quality.checks ?? []).filter(c => !c.ok).map(c => c.evidence.slice(0, 600)),
          key:digest(JSON.stringify(['report', snapshot, quality.reason, quality.pending ?? [], quality.checks ?? []])) };
      }
      attempt.rounds.push({ kind:failure.kind, ok:false, at:Date.now(), snapshot,
        ...(failure.failed && { failed:failure.failed.map(f => f.name) }), ...(failure.reason && { reason:failure.reason }) });
      const stop = keys.has(failure.key) ? 'Correção sem progresso: a mesma falha voltou na mesma versão da cópia.'
        : round >= 3 ? 'Limite de três correções na mesma sessão atingido.'
        : !current.session ? 'A sessão do Codex não ficou disponível para a correção.' : '';
      if (stop) return { ...current, usage, rodizio:{ ok:false, stopped:stop, failure } };
      keys.add(failure.key);
      last = failure;
      const dir = path.join(out, 'rodada-' + (round + 1));
      fs.mkdirSync(dir, { recursive:true, mode:0o700 });
      this.event(batch.title + ' · ' + step.title + ' · Correção ' + (round + 1) + ' na mesma sessão.');
      this.save();
      const next = await this.run({ batch:effective, step, agent, out:dir, signal, host:job.host, codexHome,
        resume:{ session:current.session, prompt:correctionPrompt(failure, round + 1), round:round + 1 } });
      signal.throwIfAborted();
      usage = addUsage(usage, next.usage);
      if (!next.ok) return { ...current, usage, rodizio:{ ok:false, failure,
        stopped:'A correção na mesma sessão não terminou. ' + (next.limit ? 'Limite da conta.' : next.error ?? '') } };
      current = { ...next, session:next.session ?? current.session };
    }
  }

  action(input, local = false) {
    const { action, id } = input;
    if (action === 'opus') {
      if (!local) throw new Error('Ligue a segunda conta do Opus pelo comando local.');
      if (input.secondary === null) {
        delete this.data.opusPool;
        this.event('Opus 5.5 só na conta Claude de cada lote.');
        return;
      }
      const ids = [].concat(input.secondary);
      this.data.opusPool = bindOpusList(this.meters.view(), ids);
      this.event('Opus 5.5 também ' + (ids.length === 1 ? 'na conta ' + ids[0] : 'nas contas ' + names(ids) + ', nessa ordem,') +
        ' quando a principal não está disponível ou já roda outra etapa.');
      return;
    }
    if (action === 'parallel') {
      if (!['automatico','serial'].includes(input.mode)) throw new Error('Modo inválido.');
      if (input.secondary !== undefined) {
        if (!local || this.active || input.mode !== 'automatico')
          throw new Error('Vincule as contas pelo comando local com as etapas paradas.');
        this.data.pool = bindPool(this.meters.view(), input.secondary);
      }
      this.data.parallel = input.mode === 'automatico';
      delete this.data.serialBy;
      this.event(this.data.parallel ? 'Modo automático. Até duas etapas leves.' :
        'Modo serial. As etapas em andamento podem terminar.');
      return;
    }
    if (action === 'classify') {
      if (!local || !this.data.paused || this.active || this.busy)
        throw new Error('Classifique pelo comando local com a fila pausada e ociosa.');
      const light = classify(this.data, input.items);
      this.event('Classificação de carga atualizada em ' + input.items.length + ' etapas. Leves, ' + light + '.');
      return { light, heavy:input.items.length - light };
    }
    if (action === 'draft') return this.draft(input, local);
    if (action === 'pause' || action === 'resume') {
      this.data.paused = action === 'pause';
      this.event(this.data.paused ? 'Fila pausada. As etapas em curso podem terminar.' : 'Fila retomada.');
      return;
    }
    if (action === 'settings') {
      if (typeof input.enabled !== 'boolean') throw new Error('Configuração inválida.');
      if (this.active) throw new Error('Aguarde a etapa atual terminar antes de mudar o orçamento.');
      this.ledger.setLimits(input.limit, input.batchLimit);
      this.data.enabled = input.enabled;
      this.event('Ergo ' + (input.enabled ? 'ligado' : 'desligado') + ' · US$ ' + input.limit + '/mês e US$ ' + input.batchLimit + '/lote.');
      return;
    }
    const batch = this.data.batches.find(b => b.id === id);
    if (!batch) throw new Error('Lote desconhecido.');
    if (action === 'deliver') {
      if (!local) throw new Error('Gere o branch pelo comando local: rodizio entregar ID.');
      if (batch.status !== 'done') throw new Error('O lote ainda não terminou. O branch sai sozinho na conclusão.');
      if (!batch.steps.some(s => s.mode === 'write')) throw new Error('Lote só de leitura. Não há código para entregar.');
      batch.reason = this.#deliver(batch);
      this.event(batch.title + ' · ' + batch.reason);
      this.save();
      if (batch.delivery.error) throw new Error(batch.delivery.error);
      return { delivery:batch.delivery };
    }
    if (action === 'feedback' && batch.status === 'done' && batch.version === 3) {
      const { firstPass, minutes, omissions, referenceId = '' } = input;
      if (typeof firstPass !== 'boolean' || !Number.isInteger(minutes) || minutes < 0 || minutes > 10080 ||
          !Number.isInteger(omissions) || omissions < 0 || omissions > 999 || typeof referenceId !== 'string' ||
          (referenceId && !this.references().some(r => r.id === referenceId)))
        throw new Error('Confira a avaliação e a referência selecionada.');
      batch.feedback = { firstPass, minutes, omissions, referenceId, at: Date.now() };
      this.event(batch.title + ' · Avaliação pessoal salva.');
      return;
    }
    if (action === 'revise' && batch.status === 'draft') {
      if (input.revision !== batch.revision) throw new Error('Rascunho desatualizado. Reabra no painel.');
      const profile = field(input.profile ?? batch.profile, 40, 'o perfil');
      this.meters.profileDir(profile);
      const gpt = gptProfile(this.meters, input.codexProfile ?? batch.codexProfile);
      if (projectBase(batch.project) !== batch.base) throw new Error('O commit mudou. Crie outro lote.');
      const proposal = plan(input);
      checkDependencies(proposal.steps, this.data.batches);
      Object.assign(batch, proposal, { profile, ...gpt, title: field(input.title ?? batch.title, 140, 'o nome do lote') });
      this.event(batch.title + ' · Plano revisado. Confira antes de aprovar.');
      return { id, revision: proposal.revision };
    }
    if (action === 'declareChecks') {
      if (!local) throw new Error('Declare as verificações pelo comando local.');
      if (batch.version !== 3 || !batch.approvedAt || ['running','validation','cancelled','done','draft'].includes(batch.status))
        throw new Error('Declare as verificações com o lote aprovado e parado.');
      if (input.revision !== batch.revision) throw new Error('O lote mudou. Confira a revisão atual antes de declarar as verificações.');
      const step = batch.steps.find(s => s.id === input.stepId);
      if (!step || step.status === 'done' || step.mode !== 'write' || step.prefer !== 'codex')
        throw new Error('Escolha uma etapa de edição pelo Codex ainda não concluída.');
      const checks = declaredChecks(input.checks);
      const manual = input.manual === undefined ? step.manual : manualItems(input.manual);
      step.checks = checks;
      if (manual?.length) step.manual = manual; else delete step.manual;
      this.event(batch.title + ' · ' + step.title + ' · Verificações declaradas pelo comando local: ' + checks.map(c => c.name).join(', ') + '.');
      const stopped = batch.steps.find(s => s.status !== 'done');
      if (batch.status === 'needs_changes' && stopped === step) {
        this.#restart(batch, { stepId:step.id, revision:batch.revision, correctionRevision:batch.correction?.revision,
          feedback:'O Rodízio passa a rodar nesta etapa as verificações declaradas. Confira a cópia, corrija o que faltar e deixe essas verificações fora de pending.' });
      } else if (batch.status === 'paused' && stopped === step && batch.dir && !this.jobs.has(batch.id)) {
        // The step now proves itself, so it resumes from the copy as it is, not from older external evidence.
        const snapshot = inspect(batch.dir);
        if (snapshot.conflict || snapshot.invalid) throw new Error('A cópia tem conflitos. Confira antes de retomar.');
        batch.snapshot = snapshot.hash;
        delete batch.validation;
        delete batch.recheck;
        step.status = 'pending';
        step.recovery = false;
        delete step.cooldown;
        batch.revision = uid();
        this.transition(batch, 'queued', 'Retomada pelo comando local com verificações declaradas.');
      } else batch.revision = uid();
      this.save();
      return { id, revision:batch.revision };
    }
    if (action === 'prepareCorrection' && batch.status === 'needs_changes' && batch.version === 3) {
      const draft = prepareCorrection(batch, input);
      batch.revision = uid();
      delete batch.evidenceWait;
      batch.correction = { ...draft, revision:batch.revision };
      const automatic = local && !input.manual && this.#autoCorrect(batch);
      if (!automatic) this.event(batch.title + ' · ' + (batch.evidenceWait || 'Correção preparada. Confira no painel antes de aprovar.'));
      return { id, revision:batch.revision, files:draft.validation?.files, automatic, evidenceWait:batch.evidenceWait };
    }
    if (action === 'correct' && batch.status === 'needs_changes') return this.#restart(batch, input);
    if (action === 'approve' && batch.status === 'draft') {
      checkDependencies(batch.steps, this.data.batches);
      const { profile, preferences, ergo } = input;
      if (typeof ergo !== 'boolean' || !Array.isArray(preferences) || preferences.length !== batch.steps.length)
        throw new Error('Confira os agentes e a reserva paga.');
      const order = preferences.map(preference);
      const codex = gptProfile(this.meters, input.codexProfile);
      if (codex.codexProfile !== (batch.codexProfile ?? 'codex') ||
          (batch.codexIdentity && batch.codexIdentity !== codex.codexIdentity))
        throw new Error('A conta GPT mudou. Revise o rascunho antes de aprovar.');
      this.meters.profileDir(field(profile, 40, 'o perfil'));
      if (projectBase(batch.project) !== batch.base) throw new Error('O commit mudou. Prepare um novo rascunho.');
      if (batch.version === 3) {
        if (batch.revision !== input.revision || batch.steps.some((s,i) => order[i] !== s.prefer) ||
            batch.profile !== profile || batch.ergo !== ergo)
          throw new Error('O plano mudou. Salve o rascunho e reveja antes de aprovar.');
        if (ergo && !this.data.enabled) throw new Error('Ergo desligado. Revise o plano.');
      } else if (ergo) {
        throw new Error('Para permitir o Ergo, revise o lote e indique uma triagem de baixo risco.');
      }
      batch.profile = profile;
      batch.identity = this.meters.view().find(a => a.id === profile)?.email;
      Object.assign(batch, codex);
      batch.ergo = ergo && this.data.enabled;
      batch.approvedAt = Date.now();
      batch.steps.forEach((s, i) => { s.prefer = order[i]; });
      this.transition(batch, 'queued', batch.autoApprovedAt ? 'Aprovação automática pela regra local.' : '');
      return;
    }
    if (action === 'cancel' && batch.status !== 'done') {
      if (batch.status === 'cancelled') return;
      if (local && input.revision !== batch.revision)
        throw new Error('O lote mudou. Confira a revisão atual antes de cancelar.');
      delete batch.recheck;
      this.waiting.delete(batch.id);
      if (['running','validation'].includes(batch.status)) {
        batch.cancelling = true;
        this.jobs.get(batch.id)?.controller.abort();
      }
      this.transition(batch, 'cancelled', 'Cópia e relatórios preservados.');
      return;
    }
    if (action === 'rerunReview' || action === 'resumeAfterCrash') {
      // The owner allowed these two without his click on 16/12/2026: neither one edits the copy.
      if (!local) throw new Error('Use o comando local para esta ação.');
      if (input.revision !== batch.revision) throw new Error('O lote mudou. Confira a revisão atual.');
      if (this.jobs.has(batch.id)) throw new Error('Aguarde o encerramento da unidade.');
      if (action === 'rerunReview') {
        const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (!reason) throw new Error('Informe o motivo para refazer a revisão.');
        const stopped = batch.steps.find(s => s.status !== 'done');
        if (batch.status !== 'needs_changes' || batch.version !== 3 || stopped !== batch.steps.at(-1) ||
            stopped.category !== 'review' || stopped.mode === 'write')
          throw new Error('Só a revisão final parada pode ser refeita pelo comando local.');
        this.#restart(batch, { stepId:stopped.id, revision:batch.revision,
          correctionRevision:batch.correction?.revision, feedback:reason }, undefined,
          'Revisão final refeita pelo comando local. ' + reason.slice(0, 300));
        this.#remember(batch, action, reason);
      } else {
        if (batch.status !== 'paused' || batch.pausedBy !== 'unit')
          throw new Error('Só a pausa causada pela queda da unidade pode ser retomada pelo comando local.');
        this.#resume(batch, 'Retomada pelo comando local depois da queda da unidade.');
        this.#remember(batch, action, 'A unidade da etapa caiu sem o serviço parar.');
      }
      this.save();
      return { id, revision:batch.revision };
    }
    if (action === 'retry' && batch.status === 'paused') {
      if (this.jobs.has(batch.id)) throw new Error('Aguarde o encerramento da unidade.');
      this.#resume(batch, 'Retomada autorizada após conferência.');
      return;
    }
    throw new Error('Ação incompatível com o estado atual do lote.');
  }

  // The scheduling pass is synchronous after the quota refresh. Reservations precede
  // the first await in execute, including during checkout and final verification.
  async tick() {
    if (this.busy || this.closing || this.data.paused || this.jobs.size >= this.limit) return;
    const pending = b => ['queued','waiting','review'].includes(b.status) && !this.jobs.has(b.id);
    const recover = b => b.status === 'needs_changes' && !b.manual && !b.correction &&
      (!b.evidenceWait || historicalProof(b)) && !this.jobs.has(b.id) && b.approvedAt && b.version === 3 && !b.ergo;
    const adoption = autonomySummary(this.home)?.automaticCorrections && Date.now() >= (this.nextAdoption ?? 0);
    const candidates = this.data.batches.filter(b => pending(b) || (adoption && recover(b))).reverse();
    if (!candidates.length) return;
    // Don't spin up quota readers while a VM, a heavy step or host pressure blocks admission.
    const active = [...this.jobs.values()];
    const hold = active.some(j => j.load === 'heavy') ? 'Uma etapa exclusiva está em execução.' :
      this.governor?.admission('light',active);
    if (hold) {
      for (const b of candidates) if (pending(b)) this.waiting.set(b.id,hold);
      return;
    }
    const started = [];
    this.busy = true;
    try {
      if (!this.lastRefresh || Date.now() - this.lastRefresh >= 60000) {
        await this.refresh();
        this.lastRefresh = Date.now();
      }
      this.waiting.clear();
      if (adoption && !this.data.paused && !this.closing && autonomySummary(this.home)?.automaticCorrections) {
        this.nextAdoption = Date.now() + 60000;
        for (const b of candidates.filter(recover)) {
          try {
            if (!this.#autoCorrect(b) && b.evidenceWait) this.event(b.title + ' · ' + b.evidenceWait);
          } catch (error) {
            this.transition(b, 'paused', 'Retomada automática suspensa. ' + error.message);
          }
        }
      }
      for (const batch of candidates) {
        if (this.data.paused || this.closing || this.jobs.size >= this.limit) break;
        if (!pending(batch)) continue;
        const step = batch.steps.find(s => s.status !== 'done');
        const dependency = step.dependsOn?.find(id => !this.data.batches.some(b => b.id === id && b.status === 'done'));
        if (dependency) {
          this.waiting.set(batch.id, 'Aguardando a conclusão do lote ' + dependency + '.');
          continue;
        }
        const active = [...this.jobs.values()];
        const verification = verificationOnly(batch,step);
        const load = verification ? 'light' : loadOf(step);
        // Test heavy eligibility against a drained queue. It never shares an active slot.
        const denied = this.governor?.admission(load, load === 'heavy' ? [] : active);
        if (denied) {
          this.waiting.set(batch.id, denied);
          continue;
        }
        const accounts = this.meters.view();
        const email = accounts.find(a => a.id === batch.profile)?.email;
        const codexEmail = selectedCodex(accounts, batch)?.email;
        if ((!email || !codexEmail) && (batch.autoApprovedAt || batch.steps.some(s => s.log?.some(a => a.autoCorrection)))) {
          this.transition(batch, 'waiting', 'Aguardando a confirmação das identidades das contas autorizadas.');
          continue;
        }
        if (batch.codexProfile && batch.codexProfile !== 'codex' && !codexEmail) {
          this.transition(batch, 'paused', 'A conta GPT selecionada está ausente. Restaure o login aprovado.');
          continue;
        }
        if ((batch.identity && email && email !== batch.identity) ||
            (batch.codexIdentity && codexEmail && batch.codexIdentity !== codexEmail)) {
          this.transition(batch, 'paused', 'A conta do perfil mudou. Restaure a conta aprovada ou crie outro lote.');
          continue;
        }
        if (email && !batch.identity) batch.identity = email;
        if (codexEmail && !batch.codexIdentity) batch.codexIdentity = codexEmail;
        if ((batch.recheck || verification) && !eligible(this.home, batch, accounts)) {
          this.transition(batch, 'paused', 'A regra de autonomia mudou. Confira a cópia antes da retomada.');
          continue;
        }
        const primary = route(accounts, batch, step, this.data.enabled, step.recovery ? step.agent : null);
        const next = chooseAccount(this.home, this.data, accounts, batch, step, active, primary);
        if (next.blocked) {
          this.waiting.set(batch.id, next.blocked);
          continue;
        }
        if (!next.agent) {
          this.transition(batch, step.category === 'review' ? 'review' : 'waiting', next.reason);
          continue;
        }
        if (next.agent === 'ergo') {
          const money = this.ledger.summary(batch.id);
          if (!this.canUseErgo() || money.available < RESERVATION_USD || money.batchAvailable < RESERVATION_USD) {
            this.transition(batch, 'waiting', !this.canUseErgo() ? 'Credencial do Ergo indisponível.'
              : 'Saldo do mês ou lote insuficiente para reservar US$ 1,35.');
            continue;
          }
        }
        let repo;
        try { repo = repositoryKey(batch.project); }
        catch {
          this.transition(batch, 'paused', 'Não foi possível identificar o repositório da etapa.');
          continue;
        }
        const blocked = conflict(active, repo, verification ? 'read' : step.mode, load);
        if (blocked) {
          this.waiting.set(batch.id, blocked);
          // Allow a single pair, then drain before an eligible heavy step.
          if (load === 'heavy' && active.some(j => j.paired)) break;
          continue;
        }
        const job = { ...next, batch, step, verification, load, repo, at:Date.now(), controller:new AbortController() };
        this.jobs.set(batch.id, job);
        if (active.length) job.paired = active[0].paired = true;
        job.task = this.execute(job);
        started.push(job.task);
      }
    } finally {
      this.busy = false;
    }
    await Promise.all(started);
  }

  async execute(job) {
    const { batch, step, agent, controller, profile, load, at:start } = job;
    const previous = step.agent;
    const attempt = { agent, profile, load, at:start,
      requestedModel:agent === 'ergo' ? ERGO_MODEL : agent === 'gcp' ? gcpModel(this.meters.view(), batch, step) : step.model,
      effort:agent === 'ergo' ? 'medium' : step.effort, revision:batch.revision };
    if (job.verification) attempt.verification = true;
    const verify = () => job.host ? job.host.request('inspect', {
      dir:batch.dir, project:batch.project, commit:batch.validation?.commit,
    }) : inspect(batch.dir);
    const verifyEvidence = snapshot => {
      if (!job.host) return checkCopy(batch, batch.validation);
      if (snapshot.invalid || snapshot.hash !== batch.validation.snapshot)
        throw new Error('A cópia não corresponde aos testes externos. Confira antes de retomar.');
    };
    const close = async () => {
      if (!job.host || job.closed) return;
      job.closed = true;
      await job.host.close();
    };
    if (batch.version === 3) {
      const prior = performance(this.data.batches).find(p => p.model === attempt.requestedModel &&
        p.category === step.category && p.effort === attempt.effort);
      attempt.estimate = prior?.estimate ?? null;
    }
    try {
      batch.status = 'running';
      batch.reason = '';
      step.status = 'running';
      this.save();
      if (this.unitFactory) {
        job.host = this.unitFactory(load, controller.signal);
        attempt.unit = job.host.name;
        await job.host.ready;
        controller.signal.throwIfAborted();
      }
      if (batch.recheck) {
        const snapshot = await verify();
        controller.signal.throwIfAborted();
        const changed = snapshot.hash !== batch.snapshot ||
          (batch.validation && batch.validation.snapshot !== snapshot.hash);
        if (snapshot.conflict || snapshot.invalid || (changed && !selfChecked(batch, step)))
          throw new Error('A cópia mudou durante a interrupção. Confira os arquivos e os testes antes de retomar.');
        if (changed) {
          // The Rodízio tests this step after the executor, so a partial edit is resumed, not trusted.
          batch.snapshot = snapshot.hash;
          delete batch.validation;
          attempt.adoptedAfterProtection = true;
          this.event(batch.title + ' · ' + step.title + ' · A cópia mudou na interrupção. A etapa continua dela e o Rodízio testa o resultado.');
        }
        delete batch.recheck;
        attempt.rechecked = true;
      }
      step.agent = agent;
      step.attempts++;
      (step.log ??= []).push(attempt);
      this.event(batch.title + ' · ' + step.title + ' · ' + profile + (previous ? ' após ' + previous : ''));
      const initial = !batch.dir;
      if (initial) {
        const { id, project, base } = batch;
        batch.dir = job.host ? await job.host.request('checkout', {home:this.home,batch:{id,project,base}})
          : checkout(this.home, batch);
        this.save();
      }
      controller.signal.throwIfAborted();
      const before = await verify();
      controller.signal.throwIfAborted();
      if (initial) batch.snapshot = before.hash;
      if (before.hash !== batch.snapshot || before.conflict) throw new Error('A cópia mudou ou possui conflitos. Confira antes de retomar.');
      if (batch.validation) {
        verifyEvidence(before);
        attempt.validation = batch.validation;
      }
      const out = path.join(this.home, 'lotes', batch.id, step.id, String(step.attempts));
      fs.mkdirSync(out, { recursive: true, mode: 0o700 });
      attempt.dir = out;
      this.save();
      const effective = agent === 'codex' && profile !== batch.codexProfile
        ? { ...batch, codexProfile:profile, codexIdentity:job.identity }
        : agent === 'claude' && profile !== batch.profile ? { ...batch, profile, identity:job.identity } : batch;
      const task = job.verification ? { ...step, mode:'read', verification:true, load:'light' } : step;
      const codexHome = batch.version === 3 && step.mode === 'write' && step.checks?.length && !job.verification &&
        agent !== 'claude' ? out + '-codex' : undefined;
      if (codexHome) fs.mkdirSync(codexHome, { recursive:true, mode:0o700 });
      let result = await this.run({ batch:effective, step:task, agent, out, signal:controller.signal, host:job.host, codexHome });
      controller.signal.throwIfAborted();
      if (codexHome) result = await this.#converge({ job, batch, step, effective, agent, out, codexHome, attempt, verify, result });
      attempt.confirmedModel = result.confirmedModel;
      attempt.usage = result.usage;
      if (batch.version === 3) {
        step.status = 'validation';
        this.transition(batch,'validation','Conferindo a cópia e os critérios.');
      }
      const after = await verify();
      await close();
      controller.signal.throwIfAborted();
      attempt.changes = after.changes;
      attempt.commit = after.commit;
      step.result = String(result.message ?? '').slice(0, 5000);
      step.report = result.report;
      if (after.conflict || (task.mode === 'read' && before.hash !== after.hash))
        throw new Error('Resultado inconsistente com a permissão da etapa ou conflito na cópia.');
      batch.snapshot = after.hash;
      if (batch.validation) {
        try {
          verifyEvidence(after);
        } catch {
          delete batch.validation;
          attempt.validationExpired = true;
        }
      }
      if (result.ok) {
        if (batch.version === 3) {
          const quality = assess(step,result,job.verification ? attempt.validation : undefined);
          if (result.rodizio?.ok) {
            // Proof produced by the Rodízio on this exact tree. It replaces the external validation.
            attempt.validation = { by:'rodizio', batchId:batch.id, stepId:step.id, attempt:step.attempts,
              snapshot:result.rodizio.snapshot, tests:result.rodizio.tests, limitations:step.manual ?? [],
              reportSha256:digest(JSON.stringify(result.rodizio.tests)) };
            if (!quality.pass && quality.reason === MISSING_TESTS) {
              quality.pass = true;
              quality.reason = '';
              delete quality.blocker;
            }
          } else if (result.rodizio?.stopped) {
            const { failure } = result.rodizio;
            quality.pass = false;
            quality.reason = result.rodizio.stopped + (failure.kind === 'report' ? ' ' + failure.reason : '');
            if (failure.kind === 'checks') {
              quality.blocker = 'code';
              quality.pending = [...quality.pending ?? [], ...failure.failed.map(f => f.name + ': ' + String(f.tail).slice(-800))];
            }
          }
          if (quality.pass && (step.retest || step.externalChecks) && !attempt.validation) {
            quality.pass = false;
            quality.blocker = 'external';
            quality.reason = 'A etapa exige testes externos desta versão.';
            quality.pending.push(quality.reason);
          }
          if (attempt.validationExpired && !result.rodizio?.ok) {
            quality.pass = false;
            quality.reason = 'A cópia mudou. Repita os testes afetados e prepare a correção com evidências atuais.';
          }
          step.quality = quality;
          step.result = quality.summary ?? step.result;
          attempt.verdict = quality.pass ? 'pass' : 'changes';
          attempt.reason = quality.reason;
          if (!quality.pass) {
            delete batch.validation;
            step.status = 'needs_changes';
            if (!this.#autoCorrect(batch)) this.transition(batch,'needs_changes',batch.evidenceWait || quality.reason);
            return;
          }
        }
        step.status = 'done';
        delete step.retest;
        step.recovery = false;
        this.event(step.title + ' · Entrega recebida de ' + agent + '.');
        const next = batch.steps.find(s => s.status !== 'done');
        // Keep the proof on the accepted attempt. A subsequent implementation has its own proof.
        if (next && next.category !== 'review') delete batch.validation;
        this.transition(batch, !next ? 'done' : next.category === 'review' ? 'review' : 'queued');
      } else if (result.limit && agent !== 'ergo' && !step.recovery && before.hash === after.hash) {
        if (batch.version === 3) {
          step.status = 'pending';
          step.recovery = true;
          step.cooldown = Date.now() + 15 * 60_000;
          this.transition(batch, step.category === 'review' ? 'review' : 'waiting',
            'Limite durante a etapa. Aguardando nova leitura para o modelo aprovado.');
          return;
        }
        step.recovery = true;
        step.status = 'pending';
        this.transition(batch, 'queued', 'Limite durante a execução, cópia intacta. Uma retomada em outro agente.');
      } else {
        throw new Error(result.error || 'Confira a entrega parcial antes de retomar.');
      }
    } catch (err) {
      try { await close(); } catch (isolation) { err = isolation; }
      // The step's unit is ordered after the service, so a restart, an install or a shutdown stops the unit first
      // and the service a few milliseconds later. Wait for that stop before blaming the unit: it aborts this job,
      // and the interruption below resumes the step like a restart.
      if (err.isolation && attempt.dir && !controller.signal.aborted) await new Promise(resolve => {
        const timer = setTimeout(resolve, this.unitGrace);
        controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once:true });
      });
      if (!controller.signal.aborted) {
        if (err.locked) {
          step.status = 'pending';
          this.transition(batch, 'waiting', err.message);
        } else {
          if (err.isolation || (this.unitFactory && !job.host)) {
            // A broken isolated unit needs the owner: it never returns to automatic on its own.
            delete this.data.serialBy;
            this.data.parallel = false;
            this.event('Retorno ao modo serial por falha na unidade isolada.');
          }
          step.status = 'paused';
          this.transition(batch, 'paused', err.message.slice(0, 400));
          // Only a unit that died while the service kept running; the local command may resume it without the owner.
          if (err.isolation) batch.pausedBy = 'unit';
        }
      }
    } finally {
      try {
        if (controller.signal.aborted) {
          step.status = 'paused';
          delete batch.cancelling;
          if (batch.status !== 'cancelled') {
            const reason = job.safety || 'Serviço interrompido.';
            attempt.verdict = job.safety ? 'protection' : 'interrupted';
            // A step with declared checks is tested by the Rodízio afterwards, so a restart is as safe to resume as a protection stop.
            const self = selfChecked(batch, step);
            const resumable = self
              ? step.log.filter(a => a.verdict === 'protection' || a.verdict === 'interrupted').length <= 3
              : !step.log.some(a => a.rechecked);
            if ((job.safety || self) && attempt.dir && resumable && eligible(this.home, batch, this.meters.view())) {
              batch.recheck = true;
              step.status = 'pending';
              this.transition(batch, 'waiting', reason + (self ? ' A etapa continua da cópia atual e o Rodízio testa o resultado.'
                : ' Após recuperação, só retoma se a cópia continuar intacta.'));
            } else {
              this.transition(batch, 'paused', reason + ' Cópia preservada. Confira antes de retomar.');
            }
          }
        }
        attempt.endedAt = Date.now();
        attempt.peak = job.peak;
        attempt.verdict ??= controller.signal.aborted ? 'cancelled' : step.status === 'pending' ? 'limit' : step.status === 'done' ? 'legacy' : 'error';
        this.save();
      } finally {
        this.jobs.delete(batch.id);
      }
      if (!this.closing && attempt.dir && !job.safety) {
        this.lastRefresh = 0;
        if (!this.governor?.reason && !this.governor?.metrics?.heavyWaiting) {
          await this.refresh();
          this.lastRefresh = Date.now();
        }
      }
    }
  }
}

import { randomBytes } from 'node:crypto';
import { declaredChecks, manualItems } from './checkspec.mjs';
import { isGcp } from './gcp-prices.mjs';

export const OPUS = 'claude-opus-5-5';
export const presets = {
  triage: { label: 'Triagem', model: 'gpt-6-luna', effort: 'high', reason: 'Classificar ou extrair dados simples em leitura.' },
  routine: { label: 'Rotina', model: 'gpt-6.2-sol', effort: 'medium', reason: 'Implementar, organizar ou documentar um pedido delimitado.' },
  visual: { label: 'Visual', model: 'gpt-6.1-terra', effort: 'medium', reason: 'Interpretar telas e imagens presentes na cópia.' },
  complex: { label: 'Técnica complexa', model: 'gpt-6.3-astra', effort: 'high', reason: 'Investigar riscos, arquitetura ou revisão técnica.' },
  strategy: { label: 'Estratégia', model: OPUS, effort: 'high', reason: 'Tomar decisões sensíveis ou de criação com o Opus.' },
  review: { label: 'Revisão obrigatória', model: OPUS, effort: 'high', reason: 'Conferir a entrega crítica contra os critérios aprovados.' },
};

export function field(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0'))
    throw new Error('Confira ' + label + ' (até ' + max + ' caracteres).');
  return value.trim();
}

const uid = () => randomBytes(8).toString('hex');
const bool = (v, label) => {
  if (v !== undefined && typeof v !== 'boolean') throw new Error('Confira ' + label + '.');
  return v === true;
};

export function loadOf(step) {
  if (step.category === 'review') return 'light';
  if (step.externalChecks && step.mode==='write' && step.prefer==='codex') return 'light';
  const text = [step.title, step.prompt, step.feedback, ...step.criteria ?? []].join(' ');
  if (/\b(?:make\s+(?:check|desktop-(?:test|vm)|servidor-test)|cargo\s+(?:test|build)|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:gate|build)|virtualbox|vboxmanage|VM|su[ií]te\s+(?:inteira|completa|pesada)|compila[cç][aã]o\s+(?:grande|completa))\b/i.test(text)) return 'heavy';
  return step.load === 'light' ? 'light' : 'heavy';
}

function prepare(s) {
  if (!['read','write'].includes(s?.mode)) throw new Error('Permissão de etapa inválida.');
  if (s.prefer !== undefined && !['codex','claude'].includes(s.prefer)) throw new Error('Escolha Claude ou Codex.');
  const category = s.category ?? (s.prefer === 'claude' ? 'strategy' : 'routine');
  if (typeof category !== 'string' || !Object.hasOwn(presets, category) || category === 'review') throw new Error('Categoria inválida.');
  const preset = presets[category];
  const model = s.model ?? preset.model;
  if (!Object.values(presets).some(p => p.model === model)) throw new Error('Modelo fora da distribuição aprovada.');
  if (category === 'triage' && s.mode !== 'read') throw new Error('Triagem exige somente leitura.');
  if (category === 'strategy' && model !== OPUS) throw new Error('Estratégia exige o Opus 5.5.');
  if (model === presets.triage.model && category !== 'triage') throw new Error('Luna exige triagem.');
  const effort = s.effort ?? Object.values(presets).find(p => p.model === model).effort;
  if (!['medium', 'high'].includes(effort) || (model === OPUS && effort !== 'high')) throw new Error('Esforço inválido para o modelo.');
  const criteria = s.criteria ?? [s.mode === 'write'
    ? 'Demonstrar a alteração pedida e o resultado das verificações aplicáveis.'
    : 'Responder ao pedido com evidência verificável e sem alterar a cópia.'];
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > 10) throw new Error('Informe de 1 a 10 critérios.');
  const load = s.load ?? (category === 'triage' ? 'light' : 'heavy');
  if (!['light','heavy','split'].includes(load) || load==='split' && (s.mode!=='write' || model===OPUS))
    throw new Error('Carga inválida. Use light ou heavy. A divisão de testes exige edição pelo Codex.');
  const dependsOn = s.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || dependsOn.length > 40 ||
      dependsOn.some(id => typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)))
    throw new Error('Confira os identificadores das dependências.');
  const checks = s.checks === undefined ? undefined : declaredChecks(s.checks);
  if (checks && (s.mode !== 'write' || model === OPUS)) throw new Error('Verificações declaradas exigem edição pelo Codex.');
  const manual = s.manual === undefined ? undefined : manualItems(s.manual);
  return { id: uid(), title: field(s.title, 160, 'o título da etapa'), prompt: field(s.prompt,16000,'o pedido'),
    load, ...(load==='split' && {externalChecks:true}), dependsOn:[...new Set(dependsOn)],
    ...(checks && {checks}), ...(manual?.length && {manual}),
    mode: s.mode, category, model, effort, prefer: model === OPUS ? 'claude' : 'codex',
    criteria: criteria.map(c => field(c, 600, 'o critério')), critical: bool(s.critical,'a criticidade'),
    attempts: 0, status: 'pending' };
}

export function allowsErgo(s) {
  return s.category === 'triage' && s.mode === 'read' && !s.critical && s.model === presets.triage.model;
}

export function plan(input) {
  const critical = bool(input.critical,'a criticidade');
  const ergo = bool(input.ergo,'a autorização do Ergo');
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 40)
    throw new Error('Use entre 1 e 40 etapas.');
  const steps = input.steps.map(prepare);
  for (const step of steps) step.load = loadOf(step);
  const required = critical || steps.some(s => s.critical);
  if (required) {
    if (steps.length >= 40) throw new Error('Reserve uma das 40 etapas para a revisão do Opus.');
    steps.push({ id: uid(), title: 'Revisão final do Opus 5.5', category: 'review', model: OPUS, effort: 'high',
      mode: 'read', prefer: 'claude', critical: true, load:'light', dependsOn:[], attempts: 0, status: 'pending',
      prompt: 'Confira o pedido, os critérios, as evidências das etapas e a cópia atual. Indique lacunas com precisão. Aprove somente se cada requisito estiver comprovado.',
      criteria: ['Todas as etapas atendem aos critérios originais e há evidência suficiente para concluir.'] });
  }
  return { version: 3, revision: uid(), critical: required, steps, ergo: ergo && steps.some(allowsErgo),
    context: input.context ? field(input.context, 12000, 'o contexto aprovado') : '' };
}

// A Google Cloud account can take the GPT slot of a batch. Its id starts with gcp:.
export function selectedCodex(accounts, { codexProfile = 'codex' }) {
  return accounts.find(a => (a.provider === 'codex' || a.provider === 'gcp') && a.id === codexProfile);
}
// Opus steps use the Claude slot. Every other step uses the GPT slot.
export const gcpSlot = (batch, step) => step.model === OPUS ? batch.profile : batch.codexProfile;
export const usesGcp = batch => isGcp(batch.profile) || isGcp(batch.codexProfile);
export function gcpModel(accounts, batch, step) {
  return accounts.find(a => a.provider === 'gcp' && a.id === gcpSlot(batch, step))?.model ?? step.model;
}

export function dispatch(accounts, batch, step, enabled) {
  const slot = gcpSlot(batch, step);
  if (isGcp(slot)) {
    // A paid account never falls back to a subscription or to the Ergo: the batch approved this one.
    const gcp = accounts.find(a => a.provider === 'gcp' && a.id === slot);
    if (!gcp) return { reason: 'Conta do Google Cloud ' + slot + ' ausente. Confira em rodizio contas.' };
    if (gcp.state !== 'ready') return { reason: 'Aguardando ' + gcp.model + ' · ' + slot + ' · ' + gcp.reason };
    if (step.cooldown && step.cooldown > Date.now())
      return { reason: 'Teto ou limite durante a etapa. Aguardando nova leitura do saldo.' };
    return { agent: 'gcp' };
  }
  const codex = selectedCodex(accounts, batch);
  if (!codex && batch.codexProfile && batch.codexProfile !== 'codex' && !isGcp(batch.codexProfile))
    return { reason: 'Conta GPT selecionada ausente. Confira o login.' };
  const claude = accounts.find(a => a.provider === 'claude' && a.id === batch.profile);
  const target = step.model === OPUS ? claude : codex;
  if (step.model !== OPUS && codex?.state !== 'unknown' &&
      !codex?.models?.some(m => m.model === step.model && m.efforts.includes(step.effort)))
    return { reason: 'Catálogo do Codex sem ' + step.model + ' · ' + step.effort + '. Aguardando disponibilidade.' };
  if (target?.state === 'ready') {
    if (step.cooldown && step.cooldown > Date.now())
      return { reason: 'Limite durante a etapa. Aguardando nova leitura da cota.' };
    return { agent: target.provider };
  }
  if (enabled && batch.ergo && allowsErgo(step) && claude?.state === 'limit' && codex?.state === 'limit')
    return { agent: 'ergo' };
  return { reason: 'Aguardando ' + (step.model === OPUS ? 'Opus 5.5 · ' + batch.profile : step.model) +
    ' · ' + (target?.reason || 'cota ou login não confirmado') };
}

// Count observed volume only. Tokens and percentages are different measurements.
export function performance(batches) {
  const groups = new Map();
  for (const b of batches) for (const s of b.steps) for (const a of s.log ?? []) {
    if (!a.requestedModel || !a.endedAt) continue;
    const key = [a.requestedModel, a.effort, s.category].join('/');
    if (!groups.has(key)) groups.set(key, { model: a.requestedModel, effort: a.effort, category:s.category,
      runs: 0, passed: 0, firstPass: 0, retries: 0, tokens: 0, measured: 0, durationMs: 0, samples: [] });
    const g = groups.get(key);
    g.runs++;
    g.durationMs += a.endedAt - a.at;
    if (a.verdict === 'pass') { g.passed++; if (a === s.log[0]) g.firstPass++; }
    if (a !== s.log[0]) g.retries++;
    if (a.usage) {
      g.tokens += a.usage.input + a.usage.output;
      g.measured++;
      if (a.verdict === 'pass') g.samples.push(a.usage.input + a.usage.output);
    }
  }
  return [...groups.values()].map(({samples, ...row}) => ({ ...row, samples: samples.length,
    estimate: samples.length < 3 ? null : samples.sort((a,b) => a-b)[Math.floor(samples.length/2)] }));
}

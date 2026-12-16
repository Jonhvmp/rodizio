import { inspect, verifyTree } from './workspace.mjs';

// Never promote a worker's free-form output into approved instructions.
export function suggestion(batch) {
  const step = batch.steps.find(s => s.status !== 'done');
  const failed = step.criteria.flatMap((text, i) => step.quality?.checks?.[i]?.ok === false ? [i + 1] : []);
  const edit = step.category === 'review' && batch.steps.slice(0, batch.steps.indexOf(step))
    .findLast(s => s.mode === 'write');
  const feedback = [
    edit ? 'Revise os pontos do parecer e corrija os problemas demonstráveis antes da nova revisão.' :
      failed.length ? 'Confira em especial os critérios ' + failed.join(', ') + ' da etapa interrompida.' :
        'Reavalie os critérios da etapa interrompida e as pendências da última tentativa.',
    'Preserve o que já passou. Confira as evidências, execute as verificações possíveis e registre o que ficar sem comprovação.',
  ].join(' ');
  return { stepId: (edit || step).id, feedback };
}

export function previousResult(step) {
  const quality = step.quality;
  return { stepId:step.id, title:step.title, attempt:step.attempts, reason:quality?.reason,
    failed:step.criteria.filter((_,i) => quality?.checks?.[i]?.ok === false),
    evidence:quality?.checks?.filter(c => !c.ok).map(c => c.evidence.slice(0, 1200)),
    pending:quality?.pending?.slice(0, 15).map(p => p.slice(0, 1000)),
    summary:quality?.summary?.slice(0, 2000) };
}

export function checkCopy(batch, validation) {
  const current = inspect(batch.dir);
  if (current.conflict || current.hash !== batch.snapshot || (validation && validation.snapshot !== current.hash))
    throw new Error('Cópia modificada. Confira a versão e os testes antes de retomar.');
  if (validation) verifyTree(batch, validation.commit);
}

function lines(items, label) {
  if (!Array.isArray(items) || !items.length || items.length > 16 ||
      items.some(s => typeof s !== 'string' || !s.trim() || s.length > 700 || /[\x00-\x1f\x7f]/.test(s)))
    throw new Error('Informe ' + label + ' em 1 a 16 linhas de até 700 caracteres cada.');
  return items.map(s => s.trim());
}

export function prepareCorrection(batch, input) {
  const step = batch.steps.find(s => s.status !== 'done');
  if (!step || step.status !== 'needs_changes' || input.revision !== batch.revision ||
      input.snapshot !== batch.snapshot || input.stepId !== step.id || input.attempt !== step.attempts)
    throw new Error('A tentativa ou a versão mudou. Consulte os detalhes do lote.');
  const draft = suggestion(batch);
  if (input.feedback !== undefined) {
    if (typeof input.feedback !== 'string' || !input.feedback.trim() || input.feedback.length > 4000 || input.feedback.includes('\0'))
      throw new Error('Confira o pedido de correção (até 4000 caracteres).');
    draft.feedback = input.feedback.trim();
  }
  checkCopy(batch);
  if (input.validation !== undefined) {
    const { commit, tests, limitations, reportSha256, failed } = input.validation ?? {};
    if ((failed !== undefined && typeof failed !== 'boolean') ||
        (failed && (step.mode !== 'write' || step.prefer !== 'codex')))
      throw new Error('Falha externa exige uma etapa de edição do Codex e um indicador booleano.');
    if (typeof reportSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(reportSha256))
      throw new Error('Informe o SHA256 do relatório externo.');
    draft.validation = { ...verifyTree(batch, commit), batchId:batch.id, stepId:step.id, attempt:step.attempts,
      snapshot:batch.snapshot, reportSha256, ...(failed && {failed:true}), tests:lines(tests, 'os testes e resultados'),
      limitations:lines(limitations, 'o alcance e os limites dos testes') };
  }
  return draft;
}

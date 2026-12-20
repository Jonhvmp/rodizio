// Lotes que esperam a pessoa, lidos pelo chat do app do Claude (MCP).
import readline from 'node:readline';

const AGENTE = { claude: 'Claude', codex: 'Codex' };
const ANDANDO = ['queued', 'waiting', 'review', 'running', 'validation'];
const DIA = 24 * 3600e3;
const agente = s => AGENTE[s.prefer] ?? s.prefer;

function etapas(b, view) {
  const n = b.steps.length;
  const lista = b.steps.map((s, i) => `${i + 1}. ${s.title} (${agente(s)})`).join('; ');
  const reserva = b.ergo ? ` Pode usar a reserva paga do Ergo até US$ ${view.ergo?.batchLimit} neste lote.` : '';
  return `${n} ${n === 1 ? 'etapa' : 'etapas'}: ${lista}.${reserva}`;
}

// The agent reruns the final read-only review by itself (rodizio revisar), so a correction aimed there needs no click.
function soRevisao(b, alvo) {
  const parada = b.steps.find(s => s.status !== 'done');
  return alvo === parada && parada === b.steps.at(-1) && parada.category === 'review' && parada.mode !== 'write';
}

export function pendencias(view, { log = [], now = Date.now() } = {}) {
  const paraVoce = [], comigo = [];
  let andando = 0;
  for (const b of view.batches) {
    const base = { id: b.id, revisao: b.revision, titulo: b.title };
    const n = b.steps.length;
    if (b.status === 'draft' && b.version === 3) {
      paraVoce.push({ ...base, tipo: 'lote', frase: etapas(b, view) });
    } else if (b.status === 'needs_changes') {
      const i = b.steps.findIndex(s => s.id === b.correction?.stepId);
      const alvo = b.steps[i];
      if (b.evidenceWait) comigo.push({ ...base, tarefa: 'testes', motivo: b.evidenceWait });
      else if (soRevisao(b, alvo)) comigo.push({ ...base, tarefa: 'revisar', ...(b.reason && { motivo: b.reason }) });
      else if (alvo) paraVoce.push({ ...base, tipo: 'correcao',
        frase: `Volta à etapa ${i + 1} de ${n}, "${alvo.title}" (${agente(alvo)}), e roda de novo dali até o fim.`,
        instrucao: b.correction.feedback });
    } else if (b.status === 'paused') {
      if (b.pausedBy === 'unit') comigo.push({ ...base, tarefa: 'retomar', ...(b.reason && { motivo: b.reason }) });
      else {
        const i = Math.max(0, b.steps.findIndex(s => s.status !== 'done'));
        paraVoce.push({ ...base, tipo: 'pausa',
          frase: `Retoma na etapa ${i + 1} de ${n}, "${b.steps[i].title}", com a cópia como está agora.`, motivo: b.reason });
      }
    } else if (ANDANDO.includes(b.status)) andando++;
  }
  return { paraVoce, comigo, feitos: log.filter(e => now - e.at < DIA), andando };
}

// Approves only what was shown, field by field, and builds the queue request from the batch, like the panel.
const ROTULO = { lote: 'Lote novo', correcao: 'Correção', pausa: 'Pausa' };
const TAREFA = { testes: 'espera testes externos', revisar: 'refazer só a revisão final (rodizio revisar ID --motivo "...")',
  retomar: 'retomar depois da queda da unidade (rodizio retomar ID)' };

const FERRAMENTAS = [
  { name: 'rodizio_pendencias', title: 'Rodízio: o que espera você',
    description: 'Lista os lotes do Rodízio que esperam o clique da pessoa (lote novo, correção ou pausa), o que fica com o agente e o que o agente fez sozinho nas últimas 24 horas. Não muda nada.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'rodizio_aprovar', title: 'Rodízio: pedir a sua aprovação',
    description: 'Pede à pessoa, num cartão do app, a aprovação de um item de rodizio_pendencias. Só o clique dela aprova. Passe o item exatamente como rodizio_pendencias devolveu, e só quando a pessoa pedir para aprovar.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'revisao', 'tipo', 'titulo', 'frase'],
      properties: { id: { type: 'string' }, revisao: { type: 'string' }, tipo: { type: 'string', enum: ['lote', 'correcao', 'pausa'] },
        titulo: { type: 'string' }, frase: { type: 'string' }, instrucao: { type: 'string' }, motivo: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
];

const iguais = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => a[k] === b[k]);

function pedido(b, tipo) {
  if (tipo === 'lote') return { action: 'approve', id: b.id, revision: b.revision, profile: b.profile,
    codexProfile: b.codexProfile ?? 'codex', ergo: b.ergo, preferences: b.steps.map(s => s.prefer) };
  if (tipo === 'correcao') return { action: 'correct', id: b.id, revision: b.revision,
    correctionRevision: b.correction?.revision, stepId: b.correction.stepId, feedback: b.correction.feedback };
  return { action: 'retry', id: b.id };
}

function texto(p) {
  const linhas = [p.paraVoce.length ? `Esperam o clique da pessoa (${p.paraVoce.length}):` : 'Nada espera o clique da pessoa.'];
  p.paraVoce.forEach((i, n) => linhas.push(`${n + 1}. ${ROTULO[i.tipo]} · "${i.titulo}" · lote ${i.id} · ${i.frase}` +
    (i.instrucao ? ` Instrução: ${i.instrucao}` : '') + (i.motivo ? ` Motivo: ${i.motivo}` : '')));
  if (p.comigo.length) linhas.push('Com o agente: ' + p.comigo.map(i => `"${i.titulo}" (lote ${i.id}): ${TAREFA[i.tarefa]}`).join('; ') + '.');
  if (p.feitos.length) linhas.push('Feito pelo agente nas últimas 24 horas: ' + p.feitos.map(e =>
    `"${e.title}" (${e.action === 'rerunReview' ? 'revisão refeita' : 'lote retomado'}): ${e.reason}`).join('; ') + '.');
  linhas.push(`Andando: ${p.andando} ${p.andando === 1 ? 'lote' : 'lotes'}.`, '', 'Itens para rodizio_aprovar: ' + JSON.stringify(p.paraVoce));
  return linhas.join('\n');
}

export function aprovar(queue, mostrado) {
  const view = queue.view();
  const atual = pendencias(view).paraVoce.find(i => i.id === mostrado?.id);
  if (!atual) throw new Error('Este lote não espera o seu clique agora. Nada foi aprovado.');
  if (atual.revisao !== mostrado.revisao)
    throw new Error('Este lote mudou depois de mostrado. Nada foi aprovado; consulte a lista de novo.');
  if (!iguais(atual, mostrado))
    throw new Error('O que foi mostrado não é o que o lote diz agora. Nada foi aprovado; consulte a lista de novo.');
  queue.action(pedido(view.batches.find(b => b.id === atual.id), atual.tipo), false);
  queue.event(atual.titulo + ' · Aprovado por você no chat.');
  return { id: atual.id, status: queue.data.batches.find(b => b.id === atual.id).status };
}

// JSON-RPC for the local bridge (rodizio mcp). rodizio/aprovar is the bridge's own method, never a listed tool.
export function mcpHandler({ queue, kick = () => {} }) {
  return msg => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Pedido inválido.' } };
    if (!('id' in msg)) return;
    const { id, method, params } = msg;
    const ok = result => ({ jsonrpc: '2.0', id, result });
    try {
      if (method === 'initialize') return ok({ protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'rodizio', title: 'Rodízio', version: '1' } });
      if (method === 'ping') return ok({});
      if (method === 'tools/list') return ok({ tools: FERRAMENTAS });
      if (method === 'tools/call' && params?.name === 'rodizio_pendencias') {
        const p = pendencias(queue.view(), { log: queue.data.agentLog ?? [] });
        return ok({ content: [{ type: 'text', text: texto(p) }], structuredContent: p });
      }
      if (method === 'tools/call' && params?.name === 'rodizio_aprovar') return ok({ isError: true, content: [{ type: 'text',
        text: 'O Rodízio só aprova pelo comando rodizio mcp, que pergunta à pessoa. Nada foi aprovado.' }] });
      if (method === 'rodizio/aprovar') {
        const result = aprovar(queue, params?.item);
        kick();
        return ok(result);
      }
      return { jsonrpc: '2.0', id, error: method === 'tools/call'
        ? { code: -32602, message: 'Ferramenta desconhecida.' } : { code: -32601, message: 'Método desconhecido.' } };
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32000, message: String(err?.message).slice(0, 400) } };
    }
  };
}

const PERGUNTA = { lote: ['aprovar o lote', 'Aprovar este lote'], correcao: ['aprovar a correção do lote', 'Aprovar esta correção'],
  pausa: ['retomar o lote', 'Retomar este lote'] };
const NADA = 'Nada foi aprovado.';

// The app shows this question on its own card. The box starts unticked, so only the person's tick approves.
export function pergunta(item) {
  const [acao, caixa] = PERGUNTA[item.tipo];
  const linhas = [`Rodízio · ${acao} "${item.titulo}"?`, item.frase];
  if (item.instrucao) linhas.push('Instrução: ' + item.instrucao);
  if (item.motivo) linhas.push('Motivo da pausa: ' + item.motivo);
  return { message: linhas.join('\n'), requestedSchema: { type: 'object', required: ['aprovar'],
    properties: { aprovar: { type: 'boolean', title: caixa, default: false } } } };
}

// stdio side of `rodizio mcp`, started by the app. It relays to the service and asks the person itself:
// rodizio_aprovar goes on only after their ticked box comes back, and the app never reaches rodizio/aprovar.
export async function ponte({ entrada, saida, chamar }) {
  const escrever = msg => saida.write(JSON.stringify(msg) + '\n');
  const abertas = new Map();
  let seq = 0, elicitacao = null;
  const resultado = (id, text, isError) => ({ jsonrpc: '2.0', id,
    result: { content: [{ type: 'text', text }], ...(isError && { isError: true }) } });

  async function aprovarComClique(id, mostrado) {
    if (!elicitacao) return resultado(id, 'Este app não mostra a pergunta do Rodízio. ' + NADA + ' Abra o painel no lote com rodizio painel.', true);
    const lista = await chamar({ jsonrpc: '2.0', id: 'lista', method: 'tools/call', params: { name: 'rodizio_pendencias', arguments: {} } });
    const atual = lista?.result?.structuredContent?.paraVoce?.find(i => i.id === mostrado?.id);
    if (!atual || !iguais(atual, mostrado))
      return resultado(id, 'O item não é o que o Rodízio mostra agora. ' + NADA + ' Consulte rodizio_pendencias de novo.', true);
    const inicio = Date.now();
    const resposta = await new Promise(responder => {
      const pedido = 'rodizio-' + ++seq;
      abertas.set(pedido, responder);
      escrever({ jsonrpc: '2.0', id: pedido, method: 'elicitation/create',
        params: { ...(elicitacao.form && { mode: 'form' }), ...pergunta(atual) } });
    });
    const { action, content } = resposta.result ?? {};
    if (action !== 'accept' || content?.aprovar !== true) {
      const motivo = resposta.error ? 'O app recusou a pergunta: ' + resposta.error.message + '.'
        : action === 'decline' ? (Date.now() - inicio < 2000 ? 'O app recusou a pergunta sem mostrá-la.' : 'A pessoa recusou no cartão.')
          : action === 'accept' ? 'A caixa ficou desmarcada.' : 'A pergunta fechou sem resposta.';
      return resultado(id, motivo + ' ' + NADA, true);
    }
    const feito = await chamar({ jsonrpc: '2.0', id: 'aprovar', method: 'rodizio/aprovar', params: { item: atual } });
    if (!feito?.result) return resultado(id, feito?.error?.message ?? 'O Rodízio não confirmou a aprovação. ' + NADA, true);
    const hora = new Date().toTimeString().slice(0, 5);
    return resultado(id, `Aprovado no cartão às ${hora}: "${atual.titulo}" ` +
      (feito.result.status === 'queued' ? 'entrou na fila.' : 'ficou ' + feito.result.status + '.'));
  }

  async function tratar(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg))
      return escrever({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Pedido inválido.' } });
    if (!('method' in msg)) {
      const responder = abertas.get(msg.id);
      abertas.delete(msg.id);
      return responder?.(msg);
    }
    const temId = 'id' in msg;
    if (String(msg.method).startsWith('rodizio/'))
      return temId && escrever({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Método desconhecido.' } });
    if (msg.method === 'initialize') elicitacao = msg.params?.capabilities?.elicitation ?? null;
    try {
      if (msg.method === 'tools/call' && msg.params?.name === 'rodizio_aprovar')
        return escrever(await aprovarComClique(msg.id, msg.params.arguments ?? {}));
      const resposta = await chamar(msg);
      if (temId && resposta) escrever(resposta);
    } catch {
      if (temId) escrever({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'O serviço do Rodízio não respondeu. Os lotes continuam salvos.' } });
    }
  }

  const vivas = new Set();
  for await (const linha of readline.createInterface({ input: entrada, crlfDelay: Infinity })) {
    if (!linha.trim()) continue;
    let msg;
    try { msg = JSON.parse(linha); } catch {
      escrever({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido.' } });
      continue;
    }
    const tarefa = tratar(msg).catch(() => {});
    vivas.add(tarefa);
    tarefa.finally(() => vivas.delete(tarefa));
  }
  for (const responder of abertas.values()) responder({ result: { action: 'cancel' } });
  abertas.clear();
  await Promise.all(vivas);
}

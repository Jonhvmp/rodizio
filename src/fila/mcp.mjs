// Lotes que esperam a pessoa, lidos pelo chat do app do Claude (MCP).
import readline from 'node:readline';
import { OPUS, gcpSlot, allowsErgo } from './plan.mjs';
import { isGcp } from './gcp-prices.mjs';

const AGENTE = { claude: 'Claude', codex: 'Codex' };
const ANDANDO = ['queued', 'waiting', 'review', 'running', 'validation'];
const DIA = 24 * 3600e3;
// Text from a batch goes into the card on one line: a control or format character would add a line or hide text.
const limpo = valor => String(valor).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
// A title goes between double quotes. Marks inside it that read as quotes (straight, typographic in Pi and Pf, the low
// double and the fullwidth one) turn into single quotes, so the title cannot seem to close the card's quotes.
const citado = valor => '"' + limpo(valor).replace(/["\p{Pi}\p{Pf}\u{201E}\u{FF02}]/gu, "'") + '"';

// The account approved for a step, with the name the panel shows (accountName in web/fila.html). Opus steps use the
// batch's Claude account and the others its GPT account (gcpSlot). A plan before version 3 can run a step on either
// subscription (route in queue.mjs), so it shows the preferred one.
function conta(b, s, contas) {
  if (b.version !== 3) return 'preferência ' + (AGENTE[s.prefer] ?? s.prefer);
  const id = gcpSlot({ ...b, codexProfile: b.codexProfile ?? 'codex' }, s);
  const a = contas.find(c => c.id === id);
  const nome = a?.name || id;
  // An account the meters no longer list (a GPT login that stopped being valid) shows by its id, marked as absent.
  return [isGcp(id) || s.model !== OPUS ? nome : 'Claude · ' + nome, !a && 'conta ausente', isGcp(id) && 'conta paga do Google Cloud']
    .filter(Boolean).join(', ');
}
const etapa = (b, s, contas) => conta(b, s, contas) + ', ' + (s.mode === 'write' ? 'edita a cópia' : 'só leitura');
// The steps given, numbered as in the batch, each with its title in quotes, its account and whether it edits the copy.
const lista = (b, steps, view) => steps.map(s => `${b.steps.indexOf(s) + 1}. ${citado(s.title)} (${etapa(b, s, view.accounts)})`).join('; ');

// The paid Ergo reserve runs only a step that allowsErgo, in a batch approved with it (dispatch in plan.mjs), so a card
// says the ceiling when one of the steps it lists can use the reserve.
const reserva = (b, steps, view) => b.ergo && steps.some(allowsErgo)
  ? ` Pode usar a reserva paga do Ergo até US$ ${view.ergo?.batchLimit} neste lote.` : '';
// The steps given, closed by a period, then the Ergo ceiling when one of them can use the paid reserve.
const listaComReserva = (b, steps, view) => lista(b, steps, view) + '.' + reserva(b, steps, view);
function etapas(b, view) {
  const n = b.steps.length;
  return `${n} ${n === 1 ? 'etapa' : 'etapas'}: ${listaComReserva(b, b.steps, view)}`;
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
    const base = { id: b.id, revisao: b.revision, titulo: limpo(b.title) };
    const n = b.steps.length;
    // Every text the card shows goes through limpo, whichever piece of the batch it came from.
    const frase = resto => limpo(`Projeto ${b.project}. ${resto}`);
    if (b.status === 'draft' && b.version === 3) {
      paraVoce.push({ ...base, tipo: 'lote', frase: frase(etapas(b, view)) });
    } else if (b.status === 'needs_changes') {
      const i = b.steps.findIndex(s => s.id === b.correction?.stepId);
      const alvo = b.steps[i];
      if (b.evidenceWait) comigo.push({ ...base, tarefa: 'testes', motivo: b.evidenceWait });
      else if (soRevisao(b, alvo)) comigo.push({ ...base, tarefa: 'revisar', ...(b.reason && { motivo: b.reason }) });
      // #restart sends every step from the chosen one back to pending, so all of them run again.
      else if (alvo) paraVoce.push({ ...base, tipo: 'correcao',
        frase: frase(`Volta à etapa ${i + 1} de ${n} e roda de novo dali até o fim: ${listaComReserva(b, b.steps.slice(i), view)}`),
        instrucao: b.correction.feedback && limpo(b.correction.feedback) });
    } else if (b.status === 'paused') {
      if (b.pausedBy === 'unit') comigo.push({ ...base, tarefa: 'retomar', ...(b.reason && { motivo: b.reason }) });
      else {
        // #resume puts back the first step not done, and the batch runs its steps in order from there; with none left it refuses.
        const i = b.steps.findIndex(s => s.status !== 'done');
        const resto = i < 0 ? 'Todas as etapas terminaram; confira o lote no painel.'
          : `Retoma na etapa ${i + 1} de ${n}, com a cópia como está agora: ${listaComReserva(b, b.steps.slice(i), view)}`;
        paraVoce.push({ ...base, tipo: 'pausa', frase: frase(resto), motivo: b.reason && limpo(b.reason) });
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

function pedido(b, item) {
  if (item.tipo === 'lote') return { action: 'approve', id: b.id, revision: b.revision, profile: b.profile,
    codexProfile: b.codexProfile ?? 'codex', ergo: b.ergo, preferences: b.steps.map(s => s.prefer) };
  // The instruction that runs is the one the card showed, so a character no screen shows never reaches the executor.
  if (item.tipo === 'correcao') return { action: 'correct', id: b.id, revision: b.revision,
    correctionRevision: b.correction?.revision, stepId: b.correction.stepId, feedback: item.instrucao };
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
  queue.action(pedido(view.batches.find(b => b.id === atual.id), atual), false);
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
  // The service already cleans the item; the bridge cleans what it shows too, in case it talks to an older service.
  const linhas = [`Rodízio · ${acao} ${citado(item.titulo)}?`, limpo(item.frase)];
  if (item.instrucao) linhas.push('Instrução: ' + limpo(item.instrucao));
  if (item.motivo) linhas.push('Motivo da pausa: ' + limpo(item.motivo));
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { login, loginCodex } from './meters.mjs';
import { prepareTelegram, telegramConfig } from './telegram.mjs';
import { configureAutonomy } from './autonomy.mjs';
import { machineLimits, machineRanges, setMachineLimit } from './resources.mjs';
import { names, stoppedNote } from './schedule.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const home = path.join(os.homedir(), '.rodizio-fila');
const cli = path.join(os.homedir(), '.local/bin/rodizio');
const skill = path.join(os.homedir(), '.claude/skills/rodizio');
const codexSkill = path.join(os.homedir(), '.agents/skills/rodizio');
const unit = 'rodizio-fila.service';
const service = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd/user', unit);
const systemctl = (...args) => execFileSync('/usr/bin/systemctl', ['--user', ...args], { stdio: ['ignore','pipe','pipe'] });
const stamp = '# Rodizio pessoal v2';
const desktop = path.join(os.homedir(), '.local/share/applications/rodizio-fila.desktop');
const app = path.join(home, 'app');
const config = () => JSON.parse(fs.readFileSync(path.join(home, 'panel.json'), 'utf8'));

function validLink(file, target) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return !stat || (stat.isSymbolicLink() && fs.readlinkSync(file) === target);
}

function managed() {
  if (!validLink(cli, path.join(app, 'bin/rodizio-fila')) || [skill,codexSkill].some(file => !validLink(file, path.join(app, 'skills/rodizio'))) ||
      [service,desktop].some(f => fs.existsSync(f) && !fs.readFileSync(f, 'utf8').startsWith(stamp)))
    throw new Error('Já existe outra instalação no comando, serviço ou skill. Nada foi substituído.');
}

async function install() {
  if (process.platform !== 'linux') throw new Error('A fila requer Linux com systemd de usuário.');
  managed();
  for (const file of ['/usr/bin/bwrap', '/usr/bin/flock', '/usr/bin/systemd-run', path.join(os.homedir(), '.claude/skills/codex-delegacao/scripts/delegar.sh')])
    fs.accessSync(file, fs.constants.X_OK);
  for (const file of [service, cli, skill, codexSkill, desktop]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(home, { mode: 0o700, recursive: true });
  fs.chmodSync(home, 0o700);
  if (fs.existsSync(service)) {
    const state = await api().catch(() => null);
    if (state?.resources?.active.length || state?.batches.some(b => ['running','validation'].includes(b.status)))
      throw new Error('Há etapas em execução. Aguarde a entrega.');
    if (state && !state.paused && state.batches.some(b => ['queued','review','waiting'].includes(b.status)))
      throw new Error('Pause a entrada de novas etapas com rodizio fila pausar antes de atualizar.');
  }
  if (!fs.existsSync(app) || fs.realpathSync(root) !== fs.realpathSync(app)) {
    const release = fs.mkdtempSync(path.join(home, 'versao-'));
    for (const part of ['src','bin/rodizio-worker','bin/rodizio-login','bin/rodizio-fila',
      'web/fila.html','skills/rodizio','hermes/plugin','LICENSE','package.json']) {
      const dest = path.join(release, part);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(path.join(root, part), dest, { recursive: true });
    }
    const link = path.join(home, 'app-' + process.pid);
    fs.symlinkSync(release, link);
    fs.renameSync(link, app);
  }
  if (fs.existsSync(path.join(home, 'hermes.json'))) {
    const { syncHermesSkill } = await import('./hermes.mjs');
    syncHermesSkill(home);
  }
  if (!fs.existsSync(cli)) fs.symlinkSync(path.join(app, 'bin/rodizio-fila'), cli);
  for (const dest of [skill,codexSkill]) if (!fs.existsSync(dest)) fs.symlinkSync(path.join(app, 'skills/rodizio'), dest);
  const quoted = value => '"' + value.replaceAll('%', '%%').replaceAll('"', '\\"') + '"';
  fs.writeFileSync(desktop, [
    stamp, '[Desktop Entry]', 'Type=Application', 'Name=Rodízio', 'Comment=Cotas e fila de trabalho',
    'Exec=' + quoted(process.execPath) + ' ' + quoted(cli) + ' painel',
    'Icon=utilities-system-monitor', 'Terminal=false', 'Categories=Development;', ''
  ].join('\n'), { mode: 0o600 });
  fs.writeFileSync(service, [
    stamp, '[Unit]', 'Description=Rodízio pessoal · fila e cotas', 'After=network-online.target',
    '[Service]', 'Type=simple', 'Environment=RODIZIO_UNIT=1', 'UMask=0077', 'WorkingDirectory=' + home,
    'Environment=' + quoted('PATH=' + process.env.PATH),
    'ExecStart=/usr/bin/flock -n -F ' + quoted(path.join(home, 'service.lock')) + ' ' +
      quoted(process.execPath) + ' --disable-warning=ExperimentalWarning ' + quoted(path.join(app, 'bin/rodizio-fila')) + ' agente',
    'Restart=on-failure', 'RestartSec=8', 'KillMode=control-group', 'TimeoutStopSec=35',
    '[Install]', 'WantedBy=default.target', ''
  ].join('\n'), { mode: 0o600 });
  systemctl('daemon-reload');
  systemctl('enable', unit);
  systemctl('restart', unit);
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (await api().catch(() => null)) {
      console.log('Fila instalada. Abra com rodizio painel.');
      return;
    }
  }
  throw new Error('O agente não respondeu. Confira journalctl --user -u ' + unit + '.');
}

async function api(payload) {
  const { port, token } = config();
  const response = await fetch('http://127.0.0.1:' + port + '/api/' + (payload ? 'action' : 'state'), {
    method: payload ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: { 'X-Rodizio-Token': token, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.erro);
  return data;
}

async function cancelBatch(args) {
  const [id, option] = args;
  if (!/^[0-9a-f]{16}$/.test(id ?? '') || args.length > 2 || (option !== undefined && option !== '--json'))
    throw new Error('Use rodizio cancelar ID [--json] com o identificador completo de um lote.');
  const find = state => state.batches.find(b => b.id === id);
  const batch = find(await api());
  if (!batch) throw new Error('Lote desconhecido. Confira o identificador do lote em rodizio fila.');
  if (batch.status === 'done') throw new Error('Lote já concluído. Histórico preservado.');
  const previous = batch.status;
  if (previous !== 'cancelled') await api({action:'cancel', id, revision:batch.revision});

  // A running batch is marked cancelled before its isolated unit has stopped.
  const deadline = Date.now() + 30000;
  while (true) {
    const state = await api();
    if (find(state)?.status !== 'cancelled') throw new Error('Cancelamento não confirmado para o lote ' + id + '.');
    if (!state.resources.active.some(job => job.id === id)) break;
    if (Date.now() >= deadline) throw new Error('Lote ' + id + ' cancelado. A unidade ainda está encerrando. Confira rodizio recursos.');
    await sleep(250);
  }
  if (option === '--json')
    return console.log(JSON.stringify({id, previous, status:'cancelled', active:false}));
  console.log('Lote ' + id + (previous === 'cancelled' ? ' já estava cancelado.' : ' cancelado.') +
    ' Cópia e relatórios preservados.');
}

// A lot finished before branch delivery existed gets its branch here. Nothing leaves the machine.
async function deliverBatch(args) {
  const [id, option] = args;
  if (!/^[0-9a-f]{16}$/.test(id ?? '') || args.length > 2 || (option !== undefined && option !== '--json'))
    throw new Error('Use rodizio entregar ID [--json] com o identificador completo de um lote concluído.');
  const { delivery } = await api({ action:'deliver', id });
  if (option === '--json') return console.log(JSON.stringify(delivery));
  const count = delivery.changed === 1 ? '1 arquivo alterado' : delivery.changed + ' arquivos alterados';
  console.log('Branch ' + delivery.branch + ' no projeto, commit ' + delivery.commit.slice(0, 12) + ', ' +
    count + ' sobre a base. Nada foi enviado ao remoto.');
}

// The two actions the owner lets the agent take without his click: neither one edits the copy.
async function agentAction(cmd, args) {
  const [id, ...rest] = args;
  const at = rest.indexOf('--motivo');
  const reason = at >= 0 ? rest[at + 1] : undefined;
  const known = new Set(['--json', '--motivo', reason]);
  if (!/^[0-9a-f]{16}$/.test(id ?? '') || rest.some(arg => !known.has(arg)) || (cmd === 'revisar' ? !reason?.trim() : at >= 0))
    throw new Error(cmd === 'revisar' ? 'Use rodizio revisar ID --motivo "texto" [--json].' : 'Use rodizio retomar ID [--json].');
  const batch = (await api()).batches.find(b => b.id === id);
  if (!batch) throw new Error('Lote desconhecido. Confira o identificador do lote em rodizio fila.');
  const action = cmd === 'revisar' ? 'rerunReview' : 'resumeAfterCrash';
  await api({ action, id, revision:batch.revision, ...(reason ? { reason } : {}) });
  const after = (await api()).batches.find(b => b.id === id);
  if (rest.includes('--json')) return console.log(JSON.stringify({ id, action, status:after?.status }));
  console.log(id + ' · ' + (cmd === 'revisar' ? 'Revisão final de volta à fila.' : 'Lote retomado.') +
    ' Situação: ' + after?.status + '.');
}

// The app starts this over stdio. Port and token come from panel.json on every message, never from the app's config.
async function mcpBridge() {
  const { ponte } = await import('./mcp.mjs');
  await ponte({ entrada: process.stdin, saida: process.stdout, chamar: async msg => {
    const { port, token } = config();
    const response = await fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(30000), headers: { 'X-Rodizio-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(msg) });
    if (response.status === 202) return;
    if (!response.ok) throw new Error('O serviço respondeu ' + response.status + '.');
    return response.json();
  } });
}

function openPanel(lote) {
  const { port, token } = config();
  const url = 'http://127.0.0.1:' + port + '/' + (lote ? '?lote=' + encodeURIComponent(lote) : '') + '#t=' + token;
  const child = spawn('/usr/bin/xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.on('error', () => console.error('Falha ao abrir o navegador da sessão gráfica.'));
  child.unref();
}

function money(n) { return 'US$ ' + n.toFixed(2).replace('.', ','); }

function machineCommand(key, value) {
  const { label, unit } = machineRanges[key];
  if (value !== undefined) setMachineLimit(home, key, value);
  console.log(label + ': ' + machineLimits(home)[key] + unit + '.' +
    (value !== undefined ? ' Vale na próxima leitura da fila.' : '') +
    (key === 'temperatura' ? ' A proteção dos 95 °C não muda.' : ''));
}

export async function main(args) {
  const [version, minor] = process.versions.node.split('.').map(Number);
  if (version < 22 || (version === 22 && minor < 13)) throw new Error('Use Node 22.13 ou superior.');
  const [cmd = 'status', sub, value] = args;
  if (cmd === 'mcp') return mcpBridge();
  if (cmd === 'instalar') return install();
  if (cmd === 'fila' && Object.hasOwn(machineRanges, sub ?? '')) return machineCommand(sub, value);
  if (cmd === 'fila' && sub === 'opus') {
    const json = args.includes('--json');
    const ids = args.slice(2).filter(arg => arg !== '--json');
    if (ids.includes('desligar') && ids.length > 1) throw new Error('Use rodizio fila opus [CONTA...|desligar] [--json].');
    if (ids.length) await api({ action:'opus', secondary:ids[0] === 'desligar' ? null : ids });
    const { resources:r } = await api();
    const bound = r?.opus ?? [], stopped = Object.keys(r?.opusBlocked ?? {});
    if (json) return console.log(JSON.stringify({ opus:bound.length ? bound : null, blocked:r?.opusBlocked ?? null }));
    const working = bound.filter(id => !stopped.includes(id));
    const hint = !stopped.length ? '' : ' ' + r.opusBlocked[stopped[0]] + ' Volte o login. Se a troca foi de propósito, ligue ' +
      (bound.length === 1 ? 'a conta' : 'as contas') + ' de novo.';
    console.log(!bound.length ? 'Opus 5.5 só na conta Claude de cada lote.'
      : !working.length ? 'Opus 5.5 ligado ' + (bound.length === 1 ? 'à conta ' : 'às contas ') + names(bound) + ', mas parado.' + hint +
        ' Se foi na principal, rode também rodizio autonomia ativar com as raízes que rodizio autonomia mostra.' +
        ' Esse ativar volta as correções ao padrão.'
      : 'Opus 5.5 também ' + (working.length === 1 ? 'na conta ' + working[0] : 'nas contas ' + names(working) + ', nessa ordem,') +
        ' quando a principal não está disponível ou já roda outra etapa, nos lotes da autonomia.' +
        (stopped.length ? ' ' + stoppedNote(stopped) : '') + hint);
    return;
  }
  if (cmd === 'hermes' || cmd === 'telegram') {
    const { hermesSetting, prepareHermes, removeHermes, probeHermes } = await import('./hermes.mjs');
    if (!sub || sub === 'status') {
      const state = await api();
      const integrated = state.hermes && Boolean(await probeHermes(home));
      console.log('Hermes · ' + (integrated ? 'conexão local disponível' : 'sem integração de orçamento'));
      console.log('Telegram · ' + (telegramConfig(home) ? 'configurado' : 'desligado'));
      return;
    }
    managed();
    const state = await api();
    if (state.batches.some(b => ['running','validation'].includes(b.status))) throw new Error('Aguarde a etapa atual terminar.');
    if (cmd === 'hermes' && sub === 'instalar') {
      const prior = hermesSetting(home);
      const activate = prepareHermes(home);
      try {
        await install();
        const billing = await activate();
        console.log('Hermes integrado · saldo mensal ' + money(billing.available) + '. Abra uma nova sessão do Hermes.');
      } catch (error) {
        if (!prior) { removeHermes(home); systemctl('restart', unit); }
        throw error;
      }
    } else if (cmd === 'hermes' && sub === 'remover') {
      removeHermes(home);
      systemctl('restart', unit);
      console.log('Hermes removido. Novas sessões voltam a usar o Bedrock diretamente.');
    } else if (cmd === 'telegram' && sub === 'ativar') {
      prepareTelegram(home);
      execFileSync('hermes', ['plugins', 'enable', 'rodizio-telegram'], { stdio: 'inherit' });
      systemctl('restart', unit);
      console.log('Reinicie o gateway do Hermes quando não houver conversas em andamento.');
    } else if (cmd === 'telegram' && sub === 'desativar') {
      fs.rmSync(path.join(home, 'telegram.json'), { force: true });
      systemctl('restart', unit);
      console.log('Canal do Rodízio no Telegram desativado.');
    } else throw new Error('Consulte rodizio --help.');
    return;
  }
  if (cmd === 'desinstalar') {
    managed();
    const { hermesSetting } = await import('./hermes.mjs');
    if (hermesSetting(home) || telegramConfig(home))
      throw new Error('Remova antes as integrações ativas com rodizio telegram desativar e rodizio hermes remover.');
    systemctl('disable', '--now', unit);
    for (const file of [cli, skill, codexSkill, service, desktop]) fs.rmSync(file, { force: true });
    systemctl('daemon-reload');
    console.log('Serviço removido. Perfis, cópias e histórico preservados em ' + home);
    return;
  }
  if (cmd === 'agente') {
    if (process.env.RODIZIO_UNIT !== '1') throw new Error('Controle o agente com systemctl --user restart rodizio-fila.');
    const { start } = await import('./server.mjs');
    const server = await start({ home });
    const stop = async () => { await server.close(); process.exit(0); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return;
  }
  if (['-h','--help','ajuda'].includes(cmd)) {
    console.log('rodizio validar ID plano.json|- [--aguardar] [--json] · testes isolados pelo coordenador local');
    console.log('rodizio autonomia correcoes automaticas | padrao');
    console.log('rodizio verificacoes LOTE ETAPA arquivo.json|- · anexa testes que o Rodízio roda na etapa e retoma o lote parado');
    console.log('rodizio cancelar ID [--json] | rodizio tarefa cancelar ID [--json]');
    console.log('rodizio entregar ID [--json] · cria o branch local rodizio/ID de um lote concluído, sem checkout nem push');
    console.log('rodizio revisar ID --motivo "texto" [--json] · refaz só a revisão final parada · rodizio retomar ID [--json] · retoma o lote pausado pela queda da unidade');
    console.log('rodizio mcp · servidor MCP do chat do app do Claude: lista o que espera você e pergunta no cartão do app antes de aprovar');
    console.log('rodizio recursos [--json]\nrodizio paralelismo status | serial | automatico [--segunda codex:APELIDO] | classificar arquivo.json|-');
    console.log((await import('./gcp-cli.mjs')).GCP_HELP);
    console.log('rodizio status | painel | contas [adicionar APELIDO | adicionar-gpt APELIDO] | atualizar | fila [pausar|continuar|memoria [4-16]|temperatura [70-92]|disco [5-50]|opus [CONTA...|desligar]] | lote arquivo.json|- | correcao ID arquivo.json|- | tarefa detalhes ID | gastos [--mes] | hermes [status|instalar|remover] | telegram [status|ativar|desativar] | doctor | instalar | desinstalar\nrodizio autonomia [status | ativar PROJETO... [--lote ID] | desativar]\nAcrescente --json às consultas. Use --manual em lote ou correcao para exigir conferência no painel.');
    return;
  }
  if (cmd === 'contas' && ['adicionar-gcp', 'remover-gcp'].includes(sub)) {
    const { gcpCommand } = await import('./gcp-cli.mjs');
    return gcpCommand({ home, sub, args: args.slice(2), api });
  }
  if (cmd === 'contas' && ['adicionar', 'adicionar-gpt'].includes(sub)) {
    try {
      await (sub === 'adicionar-gpt' ? loginCodex : login)(home, value);
    } catch (error) {
      if (process.stdin.isTTY && process.env.GNOME_TERMINAL_SCREEN) {
        const { createInterface } = await import('node:readline/promises');
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try { await rl.question(error.message + '\nPressione Enter para fechar.'); }
        finally { rl.close(); }
      }
      throw error;
    }
    await api({ action: 'refresh' });
    openPanel();
    return;
  }
  if (cmd === 'painel') {
    await api();
    openPanel();
    return;
  }
  if (cmd === 'recursos' || cmd === 'paralelismo') {
    const params = args.slice(1).filter(arg => arg !== '--json');
    const [mode='status', flag, secondary] = params;
    if (cmd === 'recursos' && params.length) throw new Error('Use rodizio recursos [--json].');
    if (mode === 'classificar' && flag && params.length === 2) {
      const items = JSON.parse(fs.readFileSync(flag === '-' ? 0 : flag, 'utf8'));
      const result = await api({action:'classify',items});
      if (args.includes('--json')) return console.log(JSON.stringify(result));
      return console.log(result.light + ' etapas leves e ' + result.heavy + ' exclusivas.');
    }
    if (mode === 'serial' && params.length === 1 ||
        mode === 'automatico' && (params.length === 1 || params.length === 3 && flag === '--segunda')) {
      await api({action:'parallel',mode,secondary});
    } else if (mode !== 'status' || params.length > 1) throw new Error('Consulte rodizio --help.');
    const {resources:r} = await api();
    if (!r) throw new Error('Instale a versão com controle de recursos.');
    if (args.includes('--json')) return console.log(JSON.stringify(r,null,2));
    const fmt = n => Number.isFinite(n) ? n.toFixed(1).replace('.',',') : '?';
    console.log((r.mode === 'serial' ? 'Serial' : 'Automático') + ' · ' + r.active.length + '/' + r.limit +
      ' em execução' + (r.paused ? ' · fila pausada' : '') + (r.secondary ? ' · segunda conta ' + r.secondary : ''));
    const m = r.metrics;
    if (m) {
      console.log('Livres em GiB · RAM ' + fmt(m.available) + ' · swap ' + fmt(m.swapFree) + ' · disco ' + fmt(m.diskFree));
      console.log('CPU ' + fmt(m.cpu) + '% · ' + fmt(m.temperature) + ' °C · pressão de memória ' +
        fmt(m.memoryPressure) + '% · pressão de disco ' + fmt(m.ioPressure) + '% · estável há ' + r.stableSeconds + ' s');
    }
    if (r.reason) console.log(r.reason);
    if (r.limited) console.log('Recuperação térmica. Apenas uma etapa leve ou validação com CPU limitada.');
    if (m?.heavyWaiting) console.log('Trava de carga pesada ocupada ou solicitada.');
    for (const a of r.active) console.log(a.id, a.profile, a.load === 'light' ? 'leve' : 'exclusiva',
      fmt(a.metrics?.memory) + ' GiB', fmt(a.metrics?.cpu) + '% CPU', a.step, a.unit ?? '');
    return;
  }
  if (cmd === 'autonomia') {
    if (sub && sub !== 'status') configureAutonomy(home, args.slice(1), await api());
    const { autonomy } = await api();
    if (args.includes('--json')) return console.log(JSON.stringify(autonomy ?? null));
    if (!autonomy) return console.log('Autonomia desligada.');
    console.log('Autonomia ativa · principal e codex · sem Ergo · revisões obrigatórias preservadas.');
    console.log(autonomy.automaticCorrections
      ? 'Correções automáticas · inclui entregas pendentes · novas tentativas exigem progresso ou novos testes.'
      : 'Correções no modo padrão.');
    for (const root of autonomy.projects) console.log('Projeto e cópias Git · ' + root);
    for (const id of autonomy.lots) console.log('Correções do lote · ' + id);
    return;
  }
  if (cmd === 'cancelar') return cancelBatch(args.slice(1));
  if (cmd === 'entregar') return deliverBatch(args.slice(1));
  if (cmd === 'revisar' || cmd === 'retomar') return agentAction(cmd, args.slice(1));
  if (cmd === 'validar') {
    if (!sub || !value || !/^[a-f0-9]{16}$/.test(sub)) throw new Error('Use rodizio validar ID plano.json ou - para stdin.');
    const { validateDelivery, waitForTarget } = await import('./validation.mjs');
    const input = JSON.parse(fs.readFileSync(value === '-' ? 0 : value,'utf8'));
    const plan = args.includes('--aguardar') ? await waitForTarget({home,api,id:sub,plan:input}) : input;
    const receipt = await validateDelivery({home,api,id:sub,plan});
    console.log(args.includes('--json') ? JSON.stringify(receipt) :
      sub+' · '+receipt.tests.length+' verificações passaram em '+receipt.commit+'. Relatório em '+receipt.file+
      (receipt.automatic ? '. Conferência na fila.' : '. '+(receipt.evidenceWait || 'Confira a correção preparada.')));
    return;
  }
  if (cmd === 'tarefa' && sub === 'cancelar') return cancelBatch(args.slice(2));
  if (cmd === 'verificacoes') {
    const [, id, stepId, file] = args;
    if (!/^[a-f0-9]{16}$/.test(id ?? '') || !/^[a-f0-9]{16}$/.test(stepId ?? '') || !file)
      throw new Error('Use rodizio verificacoes LOTE ETAPA arquivo.json ou - para stdin.');
    const data = JSON.parse(fs.readFileSync(file === '-' ? 0 : file, 'utf8'));
    const batch = (await api()).batches.find(b => b.id === id);
    if (!batch) throw new Error('Lote desconhecido. Confira o identificador do lote em rodizio fila.');
    await api({ action:'declareChecks', id, stepId, revision:batch.revision, checks:data.checks, manual:data.manual });
    const after = (await api()).batches.find(b => b.id === id);
    console.log(args.includes('--json') ? JSON.stringify({ id, status:after?.status }) :
      id + ' · ' + data.checks.length + ' verificações declaradas. Situação do lote: ' + after?.status + '.');
    return;
  }
  if (cmd === 'correcao') {
    if (!sub || !value) throw new Error('Use rodizio correcao ID arquivo.json ou - para stdin.');
    const data = JSON.parse(fs.readFileSync(value === '-' ? 0 : value, 'utf8'));
    const { id, files, automatic, evidenceWait } = await api({ ...data, id:sub, action:'prepareCorrection', manual:data.manual === true || args.includes('--manual') });
    if (evidenceWait) return console.log(id + ' · ' + evidenceWait);
    console.log('Correção preparada para ' + id + (files == null ? '' : ' · ' + files + ' arquivos conferidos') +
      (automatic ? '. Retomada automática na fila.' : '. Aguarda aprovação no painel.'));
    if (!automatic && !args.includes('--sem-painel')) openPanel(id);
    return;
  }
  if (cmd === 'lote') {
    if (!sub) throw new Error('Informe o arquivo JSON do lote ou - para stdin.');
    const data = JSON.parse(fs.readFileSync(sub === '-' ? 0 : sub, 'utf8'));
    const { id, automatic } = await api({ ...data, project: path.resolve(data.project || '.'), action:'draft',
      manual:data.manual === true || args.includes('--manual') });
    if (automatic) return console.log('Lote ' + id + ' na fila por aprovação automática. Acompanhe com rodizio tarefa detalhes ' + id + '.');
    console.log('Rascunho ' + id + ' aguardando sua aprovação.');
    if (!args.includes('--sem-painel')) openPanel(id);
    return;
  }
  if (cmd === 'fila' && ['pausar','continuar'].includes(sub))
    await api({ action: sub === 'pausar' ? 'pause' : 'resume' });
  if (cmd === 'atualizar') await api({ action: 'refresh' });
  const state = await api();
  const { accounts, batches, ergo } = state;
  if (cmd === 'doctor') {
    for (const file of [service, cli, skill, codexSkill, '/usr/bin/bwrap','/usr/bin/notify-send']) fs.accessSync(file);
    console.log('Serviço ' + systemctl('is-active', unit).toString().trim() + ' · painel autenticado · skill e isolamento presentes');
    if (state.resources) {
      console.log('Proteção da máquina · ' + (state.resources.metrics ? 'telemetria ativa' : 'aguardando telemetria') +
        ' · ' + state.resources.active.length + '/' + state.resources.limit + ' em execução. Consulte rodizio recursos.');
    }
    if (state.autonomy) console.log('Autonomia por projeto ativa. Consulte rodizio autonomia. Use --manual para manter um rascunho.');
  } else if (cmd === 'tarefa' && sub === 'detalhes') {
    const batch = batches.find(b => b.id === value || b.steps.some(s => s.id === value));
    if (!batch) throw new Error('Etapa ou lote desconhecido.');
    return console.log(JSON.stringify(batch, null, 2));
  } else if (!['fila','gastos','contas','atualizar','status'].includes(cmd)) throw new Error('Consulte rodizio --help.');
  if (args.includes('--json'))
    return console.log(JSON.stringify(({ contas: accounts, gastos: { ...ergo, gcp: state.gcp }, fila: batches })[cmd] ?? state, null, 2));
  if (cmd !== 'gastos' && cmd !== 'fila') for (const a of accounts)
    console.log(a.provider === 'gcp' ? a.name + ' · ' + a.model + ' · ' + a.project + '/' + a.region + ' · ' + a.reason
      : a.name + ' · ' + a.reason + ' · ' + a.windows.map(w => w.label + ' ' + w.used + '%').join(' · '));
  if (cmd !== 'contas') console.log('Ergo ' + ergo.month + ' UTC · ' + money(ergo.spent) + ' usados · ' + money(ergo.reserved) +
    ' reservados · ' + money(ergo.available) + ' livres · teto ' + money(ergo.limit) + ' e ' + money(ergo.batchLimit) + '/lote' + (ergo.enabled ? '' : ' · desligado'));
  if (cmd === 'gastos') for (const row of ergo.projects) console.log(row.project, money(row.spent));
  if (cmd === 'gastos' || cmd === 'status') {
    const { gcpLines } = await import('./gcp-cli.mjs');
    for (const line of gcpLines(state.gcp, { projects: cmd === 'gastos' })) console.log(line);
  }
  if (!['gastos','contas'].includes(cmd)) {
    const labels = {
      draft: 'Rascunho', queued: 'Na fila', running: 'Em execução', waiting: 'Aguardando',
      paused: 'Pausado', done: 'Concluído', cancelled: 'Cancelado',
      review: 'Aguardando revisão do Opus', validation: 'Validando', needs_changes: 'Correção necessária'
    };
    const closed = batches.filter(b => ['done', 'cancelled'].includes(b.status)).length;
    console.log('Fila ' + (state.paused ? 'pausada' : 'ativa') + ' · ' + (batches.length - closed) +
      ' em aberto · ' + closed + (closed === 1 ? ' encerrado' : ' encerrados'));
    for (const b of batches) {
      if (b.evidenceWait) {
        console.log(b.id, b.title, 'Aguardando testes ·', b.evidenceWait);
        continue;
      }
      const info = b.status !== 'needs_changes' ? b.waitReason || b.reason : b.correction?.revision
        ? 'Correção preparada' + (b.correction.validation ? ' com testes externos' : '') + '. Aguarda aprovação no painel.'
        : b.reason + ' Para preparar a correção, use rodizio correcao ' + b.id + ' - com correction.target, feedback e validation opcional.';
      const phase = b.steps.find(s => s.status !== 'done')?.verification ? ' · Conferência em leitura' : '';
      console.log(b.id, b.title, (labels[b.status] ?? b.status) + phase, b.steps.filter(s => s.status === 'done').length + '/' + b.steps.length, info);
    }
  }
}

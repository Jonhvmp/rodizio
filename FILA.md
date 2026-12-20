# Rodízio 3.0 · Fila pessoal

Abra **Rodízio** no menu do Fedora ou execute `rodizio painel`. A primeira tela mostra as contas, o consumo de cada janela, a próxima renovação e o crédito **do orçamento local** disponível para o Ergo. O saldo de créditos promocionais da AWS fica na conta AWS. Com uma conta do Google Cloud cadastrada, a tela mostra também o teto mensal e o gasto dela.

## Criar um lote

No Codex, na aba Code do Claude ou no Hermes integrado, peça **“Use o Rodízio”** ou **“Delegue ao Codex”**. A skill prepara um único rascunho. No painel, **Novo lote** permite criar um pedido sem conversar com um modelo. No terminal comum, salve um JSON como o seguinte e execute `rodizio lote pedido.json` na raiz Git do projeto.

```json
{
  "title": "Revisar o importador",
  "project": ".",
  "profile": "principal",
  "codexProfile": "codex",
  "critical": true,
  "context": "Preserve as mensagens de erro já aprovadas e os formatos antigos.",
  "ergo": false,
  "steps": [
    {"title":"Mapear", "mode":"read", "category":"triage", "prompt":"Identifique formatos e testes existentes.", "criteria":["Cita os formatos e os caminhos de teste."]},
    {"title":"Corrigir", "mode":"write", "category":"routine", "prompt":"Corrija o caso de arquivo vazio.", "criteria":["Arquivo vazio produz erro legível.", "A suíte do importador passa sem testes pulados."]}
  ]
}
```

No fluxo manual, confira o commit, a conta, os modelos, os critérios e a autorização para gasto. Ao editar um rascunho, salve e reveja a nova versão. **Aprovar lote** libera as etapas em sequência. A fila aceita até 40 etapas no total. Um lote crítico tem espaço para 39 etapas e a revisão final de leitura do Opus 5.5, gerada pelo serviço. Marcar uma etapa como crítica também exige essa revisão.

### Retirar um lote da fila

Peça ao agente para cancelar o lote pelo nome ou identificador. Ele localiza o ID completo em `rodizio fila --json`, confere a tarefa e executa `rodizio cancelar ID`. O comando equivalente é `rodizio tarefa cancelar ID`. Ambos aceitam `--json`. Um pedido de cancelamento individual dispensa cliques no painel.

O serviço confere a revisão e cancela apenas o lote indicado. Uma execução ativa recebe a interrupção e o comando verifica se a unidade saiu da lista de execuções. Se demorar mais de 30 segundos, confira o encerramento com `rodizio recursos`. A cópia, as tentativas e os relatórios ficam preservados. Repetir o cancelamento é seguro. Lotes concluídos ficam intactos. Para uma pausa temporária da fila inteira, use `rodizio fila pausar`.

### Autonomia por projeto

No computador da fila, `rodizio autonomia ativar /caminho/do/projeto` permite que o Rodízio aprove os novos lotes enviados por `rodizio lote` e as correções dos lotes aprovados nesse repositório. Inclui os worktrees registrados no Git. O comando aceita várias raízes e substitui a lista atual. Para incluir só as correções de um lote já aprovado em outro projeto, acrescente `--lote ID`. A configuração fica no computador, fora das cópias de trabalho.

- `rodizio autonomia` mostra o alcance. `rodizio autonomia desativar` desliga as próximas aprovações automáticas e preserva o trabalho já liberado. `rodizio fila pausar` segura o início das próximas etapas.
- O lote precisa usar as contas `principal` e `codex` com os mesmos logins da ativação, os modelos e esforços padrão e o Ergo desligado. Uma cota esgotada mantém a espera pela conta escolhida, a menos que uma conta de apoio ligada esteja disponível e livre: a segunda conta Codex, só no modo automático, ou uma das contas Claude de apoio do Opus (veja Perfis e cotas). A revisão obrigatória só passa com o parecer positivo do Opus confirmado.
- Para exigir conferência individual, use `rodizio lote pedido.json --manual` ou `rodizio correcao ID - --manual`. Rascunhos salvos no painel continuam aguardando aprovação. Confira a resposta do comando e acompanhe o lote com `rodizio tarefa detalhes ID`.
- No modo padrão, um defeito concreto corrigível na cópia permite uma correção automática. Uma segunda exige um novo relatório externo para a tentativa atual.
- `rodizio autonomia correcoes automaticas` mantém as contas e os projetos autorizados e inclui entregas já reprovadas, sem tocar em rascunhos, correções preparadas, lotes manuais ou pausados. A fila ativa confere a cópia, registra a retomada e exige nova revisão do Opus nas entregas críticas. Use `rodizio autonomia correcoes padrao` para voltar à regra anterior. Definir outro alcance com `ativar` também restaura o padrão.
- Um defeito identificado em `pending` com `blocker: "code"` volta para edição. Em modo automático cabe uma correção por versão, até três por etapa sem relatório novo. Alterar o texto ou a marcação dos critérios sem alterar o código não libera outra tentativa. Falta de ambiente, teste ou diagnóstico aguarda provas do coordenador. Se a revisão final identificar um defeito, a etapa de edição volta e o Opus precisa revisar de novo.
- Na retomada automática de uma edição com testes externos, o Codex confere a entrega em leitura, com limite leve, inclusive se o pedido original previa uma suíte pesada. A fila confere o commit e o conteúdo antes e depois. Exige identificação do relatório, verificação local, todos os critérios atendidos e nenhuma pendência. Se a nova conferência apontar um defeito e a edição voltar, o aceite depende de novos testes. Uma prova histórica compatível de uma tentativa anterior a esse fluxo pode passar por essa conferência uma vez.
- Conflito, cópia alterada fora da execução ou divergência de modelo exigem conferência.
- O executor continua limitado à cópia isolada. A regra não libera publicação, alteração do projeto original, acesso à produção ou gasto no Ergo.

O agente clona o commit aprovado e trabalha na cópia em `~/.rodizio-fila/lotes`. Na delegação de escrita, `RODIZIO_COPY_ONLY=1` informa ao `delegar.sh` que o Git cabe ao coordenador. A delegação comum mantém sua regra anterior. Uma recusa de escrita no índice da cópia é um limite do ambiente. Um commit exigido pelo próprio critério precisa de comprovação externa. O painel mostra a pasta da cópia e os relatórios por tentativa.

## Paralelismo e proteção do Fedora

O serviço começa em modo serial. Em **Recursos da máquina**, escolha **Ativar modo automático** para permitir até duas etapas leves, uma por conta e por lote. O modo serial e a pausa deixam terminar quem já entrou. O painel e `rodizio recursos --json` mostram as etapas ativas, as contas usadas, os limites e as leituras da máquina. O histórico registra os picos medidos. Consulte a razão de espera em `rodizio fila`.

- `rodizio paralelismo automatico --segunda codex:pessoal` vincula uma segunda conta com a fila ociosa. O serviço confere os dois logins, as cotas e o catálogo. A distribuição vale apenas para etapas Codex de lotes elegíveis pela autonomia local. Cada tentativa registra a conta efetiva. Permanecem o modelo, o esforço e a autorização de gasto. As etapas do Opus ficam na conta Claude do lote, ou numa das contas Claude de apoio ligadas por `rodizio fila opus` (veja Perfis e cotas). Uma mudança de login desabilita o uso da segunda conta.
- `rodizio paralelismo status` mostra a configuração. `rodizio paralelismo serial` suspende a distribuição e limita as próximas entradas a uma por vez. `rodizio paralelismo automatico` restaura o teto de duas com o vínculo salvo.
- No JSON da etapa, `"load":"light"` indica leitura ou alteração com verificações pequenas e dirigidas. `"load":"heavy"` reserva uso exclusivo para suíte pesada ou compilação grande. Na ausência do campo, triagem e revisão final são leves. As demais são exclusivas. O serviço eleva para exclusiva pedidos com comandos conhecidos de carga pesada. As instruções e os limites aplicados ao processo também restringem as etapas leves.
- `"dependsOn":["0123456789abcdef"]` aguarda a conclusão do lote indicado. Use IDs de lotes já aprovados. A fila busca a etapa elegível mais antiga. Worktrees do mesmo Git contam como um só repositório. Nesse caso, só duas leituras podem coincidir.
- Para classificar etapas pendentes já aprovadas, pause a fila e aguarde as execuções. Passe a `rodizio paralelismo classificar -` uma lista JSON de objetos com `id`, `revision`, `stepId` e `load`. A lista inteira precisa corresponder ao estado atual. Os pedidos, as permissões e as evidências ficam intactos.
- Em edições pelo Codex, `"load":"split"` separa a implementação leve das verificações externas obrigatórias. Os comandos pesados originais ficam a cargo do coordenador em exclusividade. A edição sozinha nunca conclui a etapa. Após o início, a exigência de teste externo fica fixa. A opção `light` sozinha continua elevando comandos pesados para carga exclusiva.

Cada tentativa usa uma unidade transitória do systemd do usuário, desde a cópia até a verificação. Os tetos aplicam-se a todos os processos da unidade, inclusive aos filhos.

| Carga | RAM | Swap | CPU | Tarefas |
| --- | --- | --- | --- | --- |
| Leve | 3 GiB | 512 MiB | 200% | 256 |
| Exclusiva | 9 GiB | 1 GiB | 600% | 512 |

O Rodízio usa `~/.cache/suite-pesada.lock` em modo exclusivo nas etapas pesadas e em `rodizio validar`. Abra a VM e as suítes externas pela mesma trava exclusiva, por exemplo `flock -o ~/.cache/suite-pesada.lock comando`. As etapas leves não pegam a trava, então o portão de testes de outra sessão começa sem esperar por elas. Enquanto alguém segura ou espera a trava, a fila não começa etapa pesada. Uma etapa leve só entra se a memória disponível cobrir o limite de memória do `maquina.json`, a reserva das etapas que já rodam e os 3 GiB dela: com `rodizio fila memoria 5` e nada rodando, são 8 GiB. Programas externos que ignoram a trava continuam sujeitos apenas aos limites do próprio sistema.

A cada 5 segundos, o serviço lê a pressão de memória e de disco, a temperatura e a capacidade disponível. Com o padrão de memória da máquina (10 GiB), exige 10 GiB livres de RAM para uma leve e 15 GiB para uma exclusiva. A segunda vaga exige 12 GiB disponíveis durante 60 segundos. Esse mínimo cobre 6 GiB para o sistema e 3 GiB para cada etapa leve. Uma queda abaixo do mínimo reinicia a contagem.

Uma leitura ausente ou vencida bloqueia entradas. A recuperação é de 120 segundos após RAM abaixo do limite de memória, swap livre abaixo desse limite menos 2 GiB, disco livre abaixo de 20 GiB, CPU acima do limite de temperatura ou pressão total média de 10 segundos acima de 5% para memória ou acima do limite de disco.

Os limites de memória, de temperatura e de pressão de disco ficam em `~/.rodizio-fila/maquina.json`. O padrão é 10 GiB, 85 °C e 10%. `rodizio fila memoria 5` aceita de 4 a 16 GiB, `rodizio fila temperatura 90` aceita de 70 a 92 °C, e `rodizio fila disco 25` aceita de 5 a 50%. As regras de memória acompanham o limite M: entrada com M GiB livres, swap livre de M menos 2 GiB, M mais 5 GiB para uma exclusiva, M mais 2 GiB para a segunda vaga, e a proteção interrompe a etapa abaixo de 40% de M. Com 5 GiB, por exemplo, são 5, 3, 10, 7 e 2 GiB. Sem o número, o comando mostra o valor atual. A fila lê o arquivo a cada amostra, sem reiniciar o serviço. Um arquivo ilegível ou com valor fora da faixa bloqueia novas etapas até ser corrigido. A proteção dos 95 °C não muda.

Depois de uma única amostra acima do limite de temperatura e menos de 5 °C acima dele, sem outro alerta, cabe uma etapa leve ou uma validação com CPU limitada quando a temperatura ficar 5 °C abaixo do limite por 30 segundos, a leitura atual estiver 10 °C abaixo dele e houver 12 GiB disponíveis. Com o padrão de 85 °C, a janela vai de 85 a 90 °C e o resfriamento é medido em 80 °C e 75 °C. A segunda vaga e as etapas pesadas continuam bloqueadas por 120 segundos. Calor em leituras consecutivas, 5 °C ou mais acima do limite, falha de telemetria durante a recuperação ou pressão em outro recurso mantêm a espera integral. A trava exclusiva e as regras de interrupção continuam valendo.

Se a RAM cair abaixo de 40% do limite de memória (4 GiB no padrão), a CPU chegar a 95 °C ou a pressão de memória passar de 15% por 10 segundos contínuos, o serviço volta ao modo serial e interrompe apenas a unidade mais recente. Preserva a cópia. Se o modo automático estava ligado, ele volta sozinho quando a máquina termina a recuperação, e também depois de um reinício do serviço. O modo serial escolhido pelo dono continua serial, e uma falha na unidade isolada mantém o serial até o dono religar. Após recuperação, uma etapa com autonomia pode retomar uma vez se a árvore, a validação e as identidades continuarem intactas. Arquivos alterados, conflitos, nova interrupção ou uma unidade sem isolamento exigem conferência.

## Distribuição e qualidade

| Categoria | Modelo e esforço | Uso |
|---|---|---|
| `triage` | GPT-6 Luna alto | Classificação e extração de baixo risco, somente leitura |
| `routine` | GPT-6.2 Sol médio | Implementação delimitada, documentação e síntese |
| `visual` | GPT-6.1 Terra médio | Imagens e telas disponíveis na cópia |
| `complex` | GPT-6.3 Astra alto | Investigação e revisão técnica complexas |
| `strategy` | Claude Opus 5.5 alto | Decisão e criação |
| `review` | Claude Opus 5.5 alto | Parecer final automático de lote crítico |

O comando antigo com `prefer` continua aceito. Em novos rascunhos, `codex` propõe Sol e `claude` propõe Opus. Para substituir a sugestão antes da aprovação, use `model` e `effort` no JSON ou edite o rascunho. A fila consulta o catálogo da assinatura e aguarda o modelo selecionado. O Codex pessoal conserva suas configurações. As conversas comuns continuam no chat.

O relatório de cada etapa registra decisões, arquivos, verificações executadas, pendências e evidências para cada critério. As etapas seguintes recebem esse contexto e leem a mesma cópia. A fila confere o formato, a cobertura dos critérios e a integridade da cópia. O relatório é o objeto JSON que fecha a resposta do executor: um parágrafo antes dele é aceito, e texto depois dele conta como relatório ausente. Os testes relatados pelo modelo ainda exigem conferência antes de aplicar a entrega. O painel distingue o modelo pedido do confirmado pelo executor. Sem confirmação do Opus 5.5 ou sem parecer positivo, a revisão crítica não passa.

### Verificações declaradas

Uma etapa de edição pelo Codex pode trazer `checks`, a lista de testes que o próprio Rodízio roda dentro da etapa, logo depois do executor e na mesma cópia. É o caminho para a etapa terminar sozinha. Cada item tem `name`, `runner` (`pytest`, `vitest`, `node` ou `bun`), `cwd`, `files` com até 12 arquivos de teste e, quando preciso, `pythonPath`, `env`, `dependencies` (caminho absoluto de um worktree do mesmo repositório com `node_modules` ou `.venv` prontos) e `services:["postgres"]`. Em pytest, `setup` roda um módulo Python antes dos testes, na mesma caixa e no mesmo banco, por exemplo `["alembic","upgrade","head"]`. Se o preparo falha, os testes não rodam e a falha volta para o executor.

Para uma etapa que ainda vai escrever os testes do que implementa, `"changed":true` faz o Rodízio rodar também os testes que a cópia criou ou alterou dentro de `cwd`, lidos do próprio Git da cópia (arquivos apagados ficam de fora). Com `changed`, `files` passa a ser opcional e serve para fixar testes que precisam rodar de qualquer jeito. Contam como teste `test_*.py` e `*_test.py` no pytest, `*.test.ts` e `*.test.tsx` no vitest, `*.test.js`, `*.test.mjs` e `*.test.cjs` no node, e as duas famílias no bun. Uma lista longa é dividida em grupos que cabem no limite do comando, e cada grupo aparece como `nome (1/3)`. Se a etapa não criou nem alterou nenhum teste nessa pasta, a verificação falha e o pedido volta ao executor para escrever os testes. `exclude` (só junto com `changed`) tira do conjunto alterado até 12 arquivos, como um teste que falha igual na base do lote; esse teste vai para `manual`.

Os testes rodam sobre uma camada temporária por cima da cópia: podem criar pastas e arquivos dentro do projeto, e essas escritas somem no fim, sem mudar a entrega.

```json
{"title":"Corrigir importação","mode":"write","category":"routine","prompt":"Corrija o caso de arquivo vazio.",
 "criteria":["Arquivo vazio produz erro legível."],
 "checks":[{"name":"api","runner":"pytest","cwd":"services/api","files":["tests/test_importa.py"],"pythonPath":["services/api/src"],
   "services":["postgres"],"setup":["alembic","upgrade","head"],"env":{"DATABASE_URL":"postgresql+asyncpg://rodizio_test@/rodizio_test?host=/db"}}],
 "manual":["Abrir o app no macOS e importar um arquivo vazio."]}
```

O executor recebe as dependências montadas somente para leitura e roda o que consegue sem banco. O sandbox do Codex recusa o socket do banco, então os testes com `postgres` só o Rodízio roda. O banco é um Postgres descartável no Podman, sem rede, com os dados em memória, e chega ao teste pelo socket em `/db`. Se uma verificação falha, a saída volta para a mesma sessão do Codex, que corrige sem reler o projeto do zero. A etapa para quando a mesma falha volta na mesma versão da cópia ou depois de três correções na tentativa. Com tudo verde, a prova do Rodízio substitui a validação externa e a conferência de leitura.

`manual` lista o que depende de outro ambiente (outro sistema operacional, VM, produção). Esses itens não viram pendência da etapa. A revisão final do Opus os registra como verificação manual.

O Claude roda com `--restricted` e só lê a cópia em `/project`. Por isso o pedido dele traz o contexto aprovado e as provas das etapas por inteiro, seja qual for o tamanho. O Codex lê `/delivery/evidencias.json` quando o contexto passa de 26.000 bytes. O arquivo fica gravado na pasta da tentativa nos dois casos.

Se a proteção do Fedora ou um reinício do serviço (instalação de versão nova, reboot, desligamento) interrompe uma etapa com verificações no meio da edição, a fila retoma sozinha a partir da cópia como ficou, até três vezes na mesma etapa, porque o Rodízio testa o resultado antes de aceitar. Etapas sem verificações continuam pedindo conferência quando a cópia muda. A unidade da etapa depende do serviço, então o systemd a para primeiro, alguns milissegundos antes do serviço. Quando a unidade cai, a fila espera até 10 s pela parada do próprio serviço antes de tratar a queda como falha e pausar o lote.

Para um lote já aprovado e parado, `rodizio verificacoes LOTE ETAPA arquivo.json` anexa as verificações (o arquivo tem `checks` e, se quiser, `manual`) e retoma a etapa. Num lote pausado, a etapa recomeça da cópia atual e a prova externa antiga deixa de valer. O comando é local e conta como aprovação de quem o roda.

### Avisos na área de trabalho

O Rodízio só avisa quando a cota semanal de uma conta acaba, uma vez por semana e por conta. A janela de 5 h e os níveis intermediários aparecem no painel e em `rodizio status`, sem aviso.

### Correção e testes externos

O coordenador pode executar `rodizio validar ID plano.json` no computador da fila com autonomia e correções automáticas ativas. O plano vem do coordenador local. Nunca copie comandos de um relatório ou use um arquivo da entrega como plano. Informe os quatro valores de `correction.target` de `rodizio tarefa detalhes ID --json` e os testes dirigidos. Por exemplo, para um projeto com Vitest na raiz, envie os dados neste formato.

```json
{
  "revision":"revisão atual",
  "snapshot":"hash da cópia",
  "stepId":"identificador da etapa",
  "attempt":1,
  "checks":[{"runner":"vitest","files":["tests/conta.test.ts"]}]
}
```

Para preparar os testes enquanto a etapa está em execução, use `--aguardar`. Substitua `attempt` e `snapshot` pelo commit `base` do lote. O comando acompanha por até duas horas a mesma revisão e etapa, sem consumir uma vaga na espera. Só começa se a etapa declarar falta de prova externa. Uma pausa, troca de etapa, correção, cancelamento ou mudança de autorização encerra a espera.

Os executores aceitos são `node` para testes nativos do Node, `vitest` e `pytest`. Cada verificação recebe arquivos explícitos, uma pasta relativa em `cwd` e, para Python, pastas de importação relativas à raiz em `pythonPath`. Por padrão usa as dependências locais em `node_modules` ou `.venv` nessa pasta do projeto. Para usar as de outro worktree do mesmo repositório, informe a raiz absoluta em `dependencies`. Num workspace do pnpm, com `pnpm-workspace.yaml` na raiz das dependências, o `vitest` e o `bun` recebem também, só para leitura, o `node_modules` da raiz e o de cada pacote do workspace até dois níveis abaixo dela, quando a pasta do pacote existe na cópia.

O comando espera a trava exclusiva do Fedora, mantém os limites de uma unidade leve e cria um commit de teste local sob `refs/rodizio/validacoes`, com índice separado. A branch e o índice de trabalho permanecem intactos. Ele testa uma exportação conferida, em leitura, sem a conta do agente ou rede. Confere de novo a tentativa e os arquivos, guarda as saídas e o relatório em `~/.rodizio-fila/validacoes` e envia a prova à fila. Falha, zero casos aprovados ou cópia alterada impedem esse envio. Para suíte completa, compilação, banco descartável, navegador ou VM, use o ambiente apropriado com a trava e o fluxo de anexos abaixo.

Em `rodizio validar`, a unidade de testes tem teto de 45% de um núcleo. O comando respeita a recuperação do serviço e verifica os sensores a cada dois segundos durante os testes. Interrompe a validação se houver alerta de temperatura ou pressão, ou se a telemetria ficar indisponível. Preserva a entrega e só envia o relatório depois de conferir a máquina novamente.

**Concluído** corresponde ao aceite do lote na cópia. Quando o lote tem etapa de edição, a conclusão cria no projeto o branch local `rodizio/ID`: um commit sobre a base do lote, com o título, o resultado de cada etapa e o caminho dos relatórios na mensagem. O Rodízio não faz checkout, merge nem push. A pasta do projeto e o branch atual ficam como estavam. Em `rodizio fila`, o motivo do lote diz o branch criado ou por que ele não saiu (cópia alterada depois do aceite, branch mexido fora do Rodízio, pasta do projeto removida). Se o branch de trabalho ainda está na base do lote, `git merge --ff-only rodizio/ID` traz a entrega sem conflito. Para um lote concluído antes desta versão, use `rodizio entregar ID [--json]`. Uma nova conclusão do mesmo lote avança o mesmo branch. A integração, o teste do instalador e a publicação continuam com o coordenador, e push e PR dependem da pessoa.

Em **Correção necessária**, a fila sugere uma etapa e um texto editável. Se o Opus pediu alterações, a sugestão volta à última etapa de edição disponível. O agente pode preparar uma orientação específica e anexar resultados de fora da fila. A autonomia usa o pedido original e trata a sugestão do agente como contexto. Quando precisar de conferência, o painel mostra o texto, os resultados e as limitações. **Aprovar correção** repete a etapa escolhida e as seguintes na mesma cópia, com os modelos e permissões do lote.

O agente consulta `rodizio tarefa detalhes ID` e guarda os quatro campos de `correction.target` antes de validar a entrega. O commit testado precisa existir no repositório de origem. Confira a árvore de teste limpa antes e depois dos testes. Registre os resultados e as limitações em relatório local e calcule seu SHA256. Envie com `rodizio correcao ID -` um JSON por stdin com aqueles quatro campos na raiz, a orientação em `feedback` e as evidências em `validation`. Para preparar sem abrir outra janela, acrescente `--sem-painel`.

```json
{
  "revision": "<revisão do lote>",
  "snapshot": "<identificador da cópia>",
  "stepId": "<etapa interrompida>",
  "attempt": 1,
  "feedback": "Confira a regressão do importador e registre o que ainda falta.",
  "validation": {
    "commit": "<hash completo do commit testado>",
    "reportSha256": "<SHA256 do relatório local>",
    "tests": ["O teste de arquivo vazio passou no navegador local."],
    "limitations": ["O ensaio usou dados sintéticos."]
  }
}
```

Cada lista aceita de 1 a 16 linhas de até 700 caracteres. Envie só o resumo necessário, sem segredos ou dados pessoais. O arquivo do relatório fica com o agente. O Rodízio verifica a correspondência do código, incluindo arquivos novos visíveis ao Git, remoções, links e permissão de execução. Arquivos ignorados e dependências locais ficam fora dessa comparação. Os resultados e o hash do relatório são declarações do agente. Sem teste externo, omita `validation`.

Se o coordenador reproduzir um defeito de código em um teste externo, pode informá-lo por `rodizio correcao` com `"failed":true` dentro de `validation`. Anexe os resultados da árvore testada e identifique o teste reprovado. A fila devolve o caso à edição autorizada do Codex, conserva o erro e exige nova prova. Falta de ambiente continua em espera.

Uma preparação nova invalida a anterior. Após a aprovação automática ou manual, os resultados externos seguem identificados para o executor e o revisor. Se a cópia mudar, a evidência perde a validade. Repita os testes afetados antes de anexar resultados à nova tentativa.

### O que o agente faz sozinho

Duas ações dispensam o clique do dono, porque nenhuma delas edita a cópia. Elas só chegam pelo terminal do computador da fila. O painel e o Telegram não as enviam.

`rodizio revisar ID --motivo "texto"` repete só a revisão final do Opus. Vale para lote em **Correção necessária** parado na última etapa, quando essa etapa é a revisão em leitura, nenhuma unidade está rodando e a cópia continua igual à revisada. O motivo vai ao Opus como instrução da nova revisão, e a espera por testes externos termina. O agente usa o comando quando a revisão anterior falhou por defeito do Rodízio ou por falta de uma prova que já está anexada. Pedir outro parecer sobre o mesmo código, sem fato novo, continua fora.

`rodizio retomar ID` retoma o lote pausado porque a unidade da etapa caiu enquanto o serviço continuava de pé. A fila marca essa pausa no lote, e as conferências são as mesmas da retomada pelo painel. Pausas por outro motivo, e as anteriores a essa marca, continuam com o dono.

Cada ação fica registrada com hora, lote e motivo, e a fila guarda as 20 mais recentes. Os dois comandos aceitam `--json`.

### Aprovar pelo chat do app do Claude

`rodizio mcp` é um servidor MCP local que o Claude Code inicia. Ele dá ao agente duas ferramentas:

- `rodizio_pendencias` lista o que espera o seu clique (lote novo, correção e pausa por outro motivo que não a queda da unidade), o que fica com o agente (correção que espera testes externos, correção só da revisão final em leitura e pausa da unidade) e o que o agente fez sozinho nas últimas 24 horas (revisão refeita e lote retomado). Ela não muda nada.
- `rodizio_aprovar` recebe um item dessa lista, e o próprio Rodízio faz a pergunta no cartão do app: nome do lote, projeto, as etapas que vão rodar e a instrução da correção ou o motivo da pausa. Na correção, as etapas vão da escolhida até o fim; na pausa, da etapa parada até o fim. Cada etapa traz o título entre aspas, a conta aprovada para ela, com o nome que o painel mostra, e se edita a cópia ou só lê. Conta do Google Cloud aparece como conta paga, e conta que saiu do medidor, como conta ausente. Num lote com a reserva paga do Ergo, o cartão diz o teto quando uma das etapas listadas pode usá-la. Na correção ou na pausa de um lote anterior à versão 3, a etapa mostra só a assinatura preferida, porque pode rodar na outra. As contas de apoio ligadas continuam valendo, como diz Autonomia por projeto. Quebras de linha e caracteres de controle ou de formatação viram espaço, e a correção aprovada no cartão roda com a instrução como o cartão mostrou. O pedido e os critérios de cada etapa ficam no painel e, num lote novo com o Telegram ligado, também no `/rver`. A caixa vem desmarcada. O lote anda quando você marca a caixa e confirma.

Antes de perguntar, o Rodízio confere, campo por campo, se o item que o agente mandou é o que a fila mostra agora. Depois do clique, confere de novo: se o lote mudou com a pergunta aberta, nada é aprovado. O pedido à fila sai do estado do lote que o serviço lê na hora do clique, e não do que o agente mandou. O evento do lote registra "Aprovado por você no chat".

O app do Claude mostra a pergunta à pessoa que está no turno, e a ferramenta não dá ao agente um jeito de responder a ela. Se o app não mostra perguntas, nada é aprovado e a resposta indica o painel. Se ele recusar a pergunta, nada é aprovado também. A ponte chama de recusa do app a que chega em menos de 2 segundos e de recusa da pessoa a que chega depois, então uma recusa rápida da pessoa aparece como do app, e uma recusa lenta do app, como da pessoa.

O serviço atende a ponte em `/mcp`, no endereço do painel, só com o token de `panel.json` e sem cabeçalho `Origin`. Nenhuma página do navegador chega lá, nem a do painel. A ponte lê a porta e o token a cada mensagem, e nada disso vai para a configuração do Claude Code. O token continua legível pelo seu usuário. Um programa seu consegue fazer o papel do app: chamar o serviço direto com o token, como já pode chamar o painel, ou iniciar `rodizio mcp` e responder à pergunta. Um hook de elicitação do Claude Code (eventos `Elicitation` e `ElicitationResult`) também pode responder no lugar da pessoa, então não configure hook que aceite essas perguntas. A pergunta impede que o agente aprove pela ferramenta. Por fora dela, vale a regra de que o agente nunca chama rotas internas, não inicia `rodizio mcp` e não cria nem altera hooks de elicitação.

Para ligar, registre o servidor uma vez com o mesmo Node 22.13+ do serviço e abra uma sessão nova:

```bash
claude mcp add --scope user rodizio -- "$(command -v node)" ~/.rodizio-fila/app/bin/rodizio-fila mcp
```

### Qualidade

Em **Qualidade**, o volume estimado usa a mediana de pelo menos três execuções aprovadas com o mesmo modelo, esforço e categoria. Os tokens podem incluir cache e não equivalem a pontos da assinatura.

Após a conclusão, registre se aceitou de primeira, os minutos de retrabalho e o número de omissões. As referências de comparação ficam em `~/.rodizio-fila/referencias.json`, uma lista local de objetos com `id`, `title`, `source` e `criteria`. Elas não são enviadas aos modelos pelo formulário de avaliação. Para incluir um exemplo em uma tarefa, selecione os trechos que podem ser compartilhados e use o campo de contexto.

## Usar pelo Hermes

Abra o Hermes na pasta do projeto. Se o aplicativo já estava aberto durante a instalação, feche e reabra o processo para carregar o novo endereço do Bedrock e a skill. Exemplo de pedido

> /rodizio Revise os testes deste projeto com o Codex. Só leitura. Não autorize o Ergo para o lote.

O Hermes prepara as etapas e abre um rascunho. Confira a pasta, o commit, as permissões e os agentes no painel do Fedora. Clique em **Aprovar lote**. Acompanhe em **Fila** e abra a etapa para ler **Resultado**. Pedidos comuns ao Hermes continuam na conversa.

O Hermes usa o Ergo para interpretar mensagens, mesmo que a execução do lote fique com o Codex. Na [CLI do Hermes](https://hermesagent.com/docs/user-guide/cli), os comandos abaixo usam o terminal local sem invocar o modelo. O prefixo `!` só vale dentro da CLI.

| Comando | Uso |
|---|---|
| `!rodizio painel` | Abrir a fila e criar um lote diretamente |
| `!rodizio status` | Ver cotas, saldo e lotes |
| `!rodizio gastos --mes` | Separar gastos do Hermes, estimativa anterior e projetos |
| `!rodizio fila` | Conferir o andamento |

### Orçamento compartilhado

O limite mensal em UTC cobre os lotes e as chamadas diretas do Hermes integrado ao perfil global do Ergo. O limite por lote vale só para os lotes. Desligar o Ergo nas configurações gerais interrompe novas chamadas das duas origens. Desmarcar a permissão em um rascunho vale apenas para aquele lote. Quando o saldo não comporta outra reserva, use os comandos locais ou o painel para continuar pelas assinaturas.

Na primeira instalação o Rodízio estima, uma única vez, o custo das sessões do modelo `global.amazon.ergo-1.0` iniciadas no mês UTC em `~/.hermes/state.db`, com o provedor `bedrock`. A estimativa usa os contadores de entrada, saída, leitura e gravação de cache do Hermes. Aparece em **Gastos por origem**. Sessões apagadas, uso em outro computador e chamadas fora desta configuração podem ficar de fora. A fatura da AWS continua sendo a referência para o custo real.

O Hermes do Fedora mantém o provedor Bedrock Converse em `us-east-1`. O instalador adiciona ao `.env` do Hermes um [endpoint específico do SDK da AWS](https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html) em HTTPS local e um arquivo de certificados que inclui o certificado local. A chave existente é preservada. O intermediário aceita apenas Converse e ConverseStream do perfil global do Ergo e limita a saída a 8.192 tokens por chamada. Se trocar de modelo ou de provedor, confira a compatibilidade e a cobertura do orçamento. Aplicativos que carreguem o mesmo arquivo de ambiente também podem herdar o endpoint. Se o serviço local parar, o Hermes integrado perde acesso ao modelo até a recuperação. Não há desvio automático para a AWS.

### Telegram opcional

O Telegram vem desligado. A instalação do Hermes no Fedora pode funcionar sem bot. Use apenas um bot exclusivo por gateway. Dois processos lendo o mesmo bot podem interromper a entrega de mensagens e os agendamentos do gateway de outra máquina.

Quando decidir ativar, configure no Hermes do Fedora o bot exclusivo e um único usuário autorizado. Use o mecanismo de configuração do próprio Hermes para `TELEGRAM_BOT_TOKEN` e `TELEGRAM_ALLOWED_USERS`. Com o Telegram conectado, execute `rodizio telegram ativar` e reinicie o gateway do Hermes quando estiver ocioso. Confira `/rajuda` no privado. Para desativar a comunicação do Rodízio, use `rodizio telegram desativar`.

| Comando no privado | Ação |
|---|---|
| `/rodizio` seguido de um pedido | Usar o modelo do Hermes para preparar um rascunho |
| `/rstatus`, `/rgastos`, `/rfila` | Consultar cotas, saldo e lotes sem chamar o modelo |
| `/rver ID` | Conferir o lote e receber um código de uso único por cinco minutos |
| `/raprovar ID CÓDIGO` | Aprovar as etapas exibidas, com as permissões e limites conferidos |
| `/rdescartar ID CÓDIGO` | Descartar o rascunho |

Use os comandos de confirmação diretamente. Uma nova revisão invalida o código anterior. Mudança de conta, orçamento, etapas ou commit exige nova conferência. Lotes extensos exigem revisão no painel. Os avisos automáticos de rascunho, espera, pausa por erro e conclusão levam só o estado e o identificador. A consulta explícita de um rascunho envia os pedidos e a pasta à conversa privada. Não coloque segredos no pedido.

## Perfis e cotas

- O perfil `principal` usa o Claude Code já conectado. Para outro e-mail, escolha **+ Conta Claude** ou execute `rodizio contas adicionar trabalho`. Autorize a conta na janela oficial. No Fedora com Brave, o login abre em janela privada. O perfil adicional fica em `~/.rodizio-fila/profiles/trabalho`.
- `rodizio fila opus trabalho` liga essa segunda conta Claude para as etapas do Opus 5.5, como estratégia e revisão final. Para ligar várias, passe todas na ordem em que devem ser tentadas, por exemplo `rodizio fila opus trabalho outra`. Cada comando substitui a lista. As contas de apoio só entram nos lotes que a autonomia aceita (veja `rodizio autonomia`), quando a `principal` não aparece como **Disponível** em `rodizio contas` (chegou ao limite de despacho de 70%, está sem leitura válida da cota ou tem outro bloqueio do medidor) ou já roda outra etapa. Cada uma só entra se estiver disponível e livre, e a primeira da lista nessas condições fica com a etapa. Com a `principal` disponível e livre, o Opus continua nela. No modo automático, duas etapas leves do Opus, como as revisões finais, podem rodar ao mesmo tempo, cada uma numa conta. Com duas contas de apoio, isso vale também com a `principal` no limite. A tentativa registra a conta usada, e o lote mantém o perfil aprovado. Um limite no meio da etapa segue a regra de antes, em todas as contas: na primeira vez, com a cópia intacta, a etapa espera ao menos 15 minutos e tenta de novo; num segundo limite, ou com a cópia já alterada, o lote pausa para conferência. O comando é local e confere que todas as contas, a `principal` inclusive, têm logins diferentes. Se o login de uma conta de apoio mudar, só ela fica parada até o login voltar, e a espera da etapa do Opus avisa qual parou. Se a troca foi de propósito, ligue as contas de novo. Se o login da `principal` mudar, todas as contas de apoio ficam paradas, e os lotes aprovados antes da troca pausam para conferência, como já acontecia. Depois de uma troca de propósito na `principal`, as contas de apoio só voltam quando você roda de novo `rodizio autonomia ativar` com as raízes que `rodizio autonomia` mostra e liga as contas de novo. Esse `ativar` volta as correções ao modo padrão. `rodizio fila opus` mostra as contas ligadas e quais pararam, `rodizio fila opus --json` traz a lista em `opus` e cada conta parada, com o motivo, em `blocked`, e `rodizio fila opus desligar` devolve o Opus só à conta de cada lote.
- Para adicionar uma conta sua do ChatGPT, escolha **+ Conta GPT**, dê um apelido, por exemplo `trabalho`, e clique em **Conectar conta**. O equivalente no terminal é `rodizio contas adicionar-gpt trabalho`. Conclua o login oficial do Codex com o ChatGPT. Confira o e-mail antes de autorizar. O login principal fica em `~/.codex` e o adicional em `~/.rodizio-fila/codex-profiles/trabalho`. Não compartilhe essas pastas.
- Em **Novo lote** ou **Editar rascunho**, use **Conta GPT (Codex)**. Confira o e-mail ao aprovar. No JSON, `codexProfile` usa o identificador de `rodizio contas --json`, por exemplo `codex:trabalho`. O padrão continua `codex`. Somente a distribuição autorizada no modo automático permite usar a segunda conta. Se um login explicitamente escolhido desaparecer ou mudar de e-mail, o lote pausa.
- O login de cada CLI é administrado pelo próprio aplicativo. A escolha do lote não troca a conta do Desktop. Conversas e agentes fora da fila continuam independentes.
- O agente mede o Claude por `/usage` e o Codex pelo App Server local a cada 15 minutos e em torno das execuções. `rodizio atualizar` pede uma leitura imediata. Uma leitura desconhecida ou vencida impede usar a conta e a reserva paga. A previsão depende de histórico suficiente na mesma janela.
- Limites de despacho de 70% para Claude e 85% para Codex. Uma etapa em curso pode gastar parte da reserva. Nos novos lotes, atingir o limite com a cópia intacta aguarda a próxima leitura e preserva o modelo aprovado. Edições parciais, conflitos, mudança de identidade ou reinício do serviço durante uma execução exigem conferência.
- `rodizio fila pausar` deixa as etapas atuais terminarem. `rodizio fila continuar` retoma a fila. Um lote interrompido tem um botão de retomada próprio. Cancelar preserva os resultados locais.
- `rodizio status`, `rodizio contas`, `rodizio fila`, `rodizio gastos --mes` e `rodizio tarefa detalhes ID` consultam o serviço. Use `--json` para automação.

## Reserva paga

O Ergo vem desmarcado. Só pode cobrir uma triagem de leitura com Luna que não seja marcada como crítica. Exige autorização do lote e da configuração global, saldo e confirmação de reserva atingida pelas duas assinaturas. A falta de login ou leitura não libera cobrança. O intermediário local usa a variável AWS_BEARER_TOKEN_BEDROCK ou a entrada correspondente de `~/.hermes/.env`. A chave fica fora do agente de programação. O provedor da fila usa o perfil global do Ergo 1.0 via Responses em us-west-2.

Os limites iniciais são **US$ 50 por mês UTC** e **US$ 10 por lote**, editáveis com confirmação no painel. O teto do lote acompanha a mesma tarefa na virada do mês. Toda chamada exige saldo para reservar US$ 1,35. A reserva considera até 1.048.576 tokens de entrada à tarifa de gravação e 8.192 de saída. Após a resposta, o livro em SQLite registra o consumo bruto e libera a diferença. Uma resposta sem medição confiável mantém a reserva. O painel pode indicar saldo positivo insuficiente para outra chamada.

A referência em 14/12/2026 é a [tabela da AWS](https://aws.amazon.com/products/ergo/pricing/), em dólares por milhão de tokens. Entrada custa 1, saída 3, leitura de cache 0,03 e gravação 1,25. Confira as tarifas antes de atualizar o modelo ou mudar a região. O controle se aplica apenas às chamadas desta instalação. Não inclui tributos, outros consumidores da AWS ou chamadas externas. O gasto bruto conta mesmo quando os créditos AWS cobrem a fatura. Preserve o banco `ergo.sqlite` para manter o controle de despesas.

## Contas do Google Cloud

Uma conta do Google Cloud chama o Claude ou o Gemini pela Vertex AI com a credencial do seu projeto, e a cobrança sai na fatura desse projeto. Cada conta tem um modelo e um teto mensal próprio, contado no mês em UTC. Ela só trabalha nos lotes que a escolherem. A fila nunca recorre a ela quando as assinaturas chegam ao limite.

- No painel, **+ Conta GCP** pede apelido, ID do projeto, região (padrão `global`), modelo, teto mensal e, se quiser, o arquivo de credencial. Sem arquivo, vale o login do gcloud (`gcloud auth application-default login`, que grava `~/.config/gcloud/application_default_credentials.json`). A chave JSON de uma conta de serviço com acesso à Vertex também serve. **Alterar conta** muda o teto, o modelo ou a credencial.
- No terminal, `rodizio contas adicionar-gcp vertex --projeto meu-projeto --modelo gemini-3.8-flash --teto 20` faz o mesmo. As opções são `--regiao us-east5`, `--credencial ~/chave.json` e `--precos '{"input":1.5,"output":9}'`, esta para um modelo fora da tabela, em dólares por milhão de tokens. O comando mostra o preço, a reserva mínima por chamada e a credencial e pede que você digite o apelido. Fora de um terminal interativo ele recusa, porque o teto autoriza gasto. `rodizio contas remover-gcp vertex` remove a conta quando nenhum lote em aberto a usa. O histórico de gastos fica.
- No lote, a conta GCP ocupa o lugar da conta GPT, que atende todas as etapas fora do Opus. Se o modelo dela for `claude-opus-5-5`, ela pode ocupar o lugar da conta do Claude. No JSON, use o `id` de `rodizio contas --json`, por exemplo `"codexProfile":"gcp:vertex"`. A etapa roda no modelo da conta, e a tentativa registra o modelo pedido e o que o Google confirmou.
- Um lote com conta GCP nunca é aprovado sozinho, mesmo com a autonomia do projeto ativa.
- Trocar o projeto, a região ou o modelo muda a identidade da conta. Lotes já aprovados com ela pausam e pedem nova conferência.
- Com o teto esgotado, a etapa espera o mês seguinte ou um teto maior. Ela não passa para uma assinatura nem para o Ergo.
- `rodizio gastos` lista o gasto de cada conta por projeto e `rodizio gastos --json` traz o resumo em `gcp`.

A credencial do Google fica no serviço. Cada tentativa recebe um intermediário local em 127.0.0.1 com uma senha própria, e o executor só fala com ele. O intermediário fixa o projeto, a região e o modelo da conta. Ele recusa o que é cobrado fora da tabela de tokens: busca do Google, execução de código, cache explícito do Gemini, arquivos por endereço, áudio e vídeo. A saída fica limitada a 64.000 tokens no Claude e 65.536 no Gemini. Antes de cada chamada, o intermediário reserva o pior caso: a entrada pelo tamanho do pedido mais 16.384 tokens, na tarifa de entrada mais cara, e a saída máxima (no Gemini, o dobro, porque o raciocínio é cobrado como saída). Depois, acerta pelo consumo que o Google informa. Uma recusa do Google libera a reserva. Uma resposta cortada ou sem consumo mantém a reserva e encerra a tentativa. O livro fica em `~/.rodizio-fila/gcp.sqlite`.

Os executores rodam na mesma sandbox das outras contas e só com ferramentas de arquivo. O Claude Code roda em modo Vertex com Read, Glob e Grep, mais Edit e Write nas etapas de edição. O Gemini CLI tem leitura e busca, mais `replace` e `write_file` nas etapas de edição, sem shell, web ou MCP. As pastas `.gemini` e `.env` da cópia ficam ocultas para o Gemini, que poderia trocar de endpoint ou de ferramentas por elas. As correções com verificações declaradas retomam a mesma sessão.

Os preços vêm da tabela pública da Vertex lida em 15/12/2026, no endpoint global. As regiões custam 10% a mais, menos o Gemini 2.5. Créditos promocionais do Google abatem a fatura, não o teto, que conta o preço de tabela como no Ergo. Confira no Model Garden do projeto se o modelo está habilitado e se o ID bate: um ID errado volta como HTTP 404, sem cobrança.

## Instalação e manutenção

Antes de atualizar uma fila com trabalhos abertos, execute `rodizio fila pausar` e aguarde o término das etapas em execução ou validação. Depois da instalação, confira `rodizio doctor` e `rodizio recursos` e use `rodizio fila continuar`. Para verificar os limites no Fedora com cópias e travas descartáveis, rode `RODIZIO_SYSTEMD_TEST=1 node --test test/fila-resources.test.mjs test/fila-plan.test.mjs`.

Requer Linux com systemd de usuário, Node 22.13+, Git, Bash, Python 3, bubblewrap, flock, Claude Code com relatório estruturado, Codex CLI com App Server, a rotina local `~/.claude/skills/codex-delegacao/scripts/delegar.sh`, notify-send e xdg-open. O botão de login usa GNOME Terminal. O suporte a `node:sqlite` ainda pode emitir aviso experimental.

- Execute `node bin/rodizio-fila instalar` neste repositório para instalar ou atualizar. O instalador registra o serviço `rodizio-fila.service`, o comando, o atalho e a skill para Claude e Codex. A cópia do Hermes é atualizada se a integração estiver ativa. Use uma nova sessão se a lista de skills já estiver carregada.
- Com o Hermes configurado para usar o Ergo pelo Bedrock, execute `rodizio hermes instalar` para instalar a skill e o orçamento compartilhado. Requer OpenSSL e a porta local 24379 livre na primeira instalação. O certificado local vale dois anos. Repita o comando no último mês de validade para renovar. Confira `rodizio hermes status` e `hermes skills list --enabled-only`. Reinicie os processos do Hermes que já estavam abertos, inclusive o gateway se estiver em uso.
- Para remover, desative primeiro o Telegram se estiver configurado e execute `rodizio hermes remover`. As novas sessões do Hermes voltam ao Bedrock direto, fora do teto da fila. O histórico de gastos é mantido.
- `rodizio doctor` verifica a instalação. Para diagnóstico, use `systemctl --user status rodizio-fila`. O serviço inicia com a sessão de usuário. A atualização é manual.
- `rodizio desinstalar` remove os atalhos, a skill e o serviço. Conserva as versões, perfis, banco e entregas em `~/.rodizio-fila`.
- Execute `node --test` para a suíte normal e `RODIZIO_E2E=1 node --test test/fila-worker-e2e.test.mjs` para a integração com o Codex instalado e Bedrock simulado.
- `node --test --test-concurrency=1 test/fila-gcp.test.mjs` cobre as contas do Google Cloud com o Google simulado e credenciais falsas. Com `RODIZIO_PLAYWRIGHT`, o mesmo arquivo testa o cadastro e a escolha da conta no painel.
- `RODIZIO_PLAYWRIGHT=/caminho/para/node_modules/playwright node --test test/fila-painel.test.mjs` testa o ciclo inteiro com um serviço temporário e modelos simulados. Para validar uma leitura real, `RODIZIO_CODEX_LIVE=1 node --test test/fila-codex-live.test.mjs` consome uma tarefa da assinatura do Codex em repositório descartável.
- Para testar o Hermes instalado sem rede externa, rode os comandos abaixo a partir da raiz do repositório. Ambos usam perfis temporários.

```bash
bwrap --unshare-net --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --setenv RODIZIO_HERMES_E2E 1 -- node --test test/fila-hermes-e2e.test.mjs
bwrap --unshare-net --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --setenv RODIZIO_HERMES_E2E 1 -- python3 -B -m unittest discover -s hermes/tests
```

O painel escuta somente em 127.0.0.1. O comando abre uma URL autenticada. Não compartilhe essa URL. O serviço e os dados são do seu usuário local. Aprove apenas repositórios e tarefas de confiança. O pedido, arquivos lidos e resultados podem ir aos provedores autorizados. O trabalhador Claude usa ferramentas de arquivos restritas. Codex e Ergo executam comandos no sandbox do Codex, sem acesso de rede das ferramentas. A cópia isolada não recebe a pasta pessoal inteira, a chave AWS, a credencial do Google, o painel ou o banco de despesas. O executor do Google Cloud recebe só a senha do intermediário da tentativa.

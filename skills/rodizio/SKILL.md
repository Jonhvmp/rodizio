---
name: rodizio
description: Use no Codex, Claude Code ou Hermes quando a pessoa pedir “use o Rodízio”, “delegue ao Codex”, “manda pro Codex”, cotas, saldo do Ergo ou acompanhamento da fila. Pedidos comuns de programação, discussões sobre o projeto e comandos próprios de revisão continuam na sessão.
license: MIT
metadata:
  author: Autores do Rodízio
---

# Rodízio pessoal

Consulte o serviço local com `~/.local/bin/rodizio doctor`. Se falhar, informe o erro sem iniciar agentes por fora. Para consultas, use `rodizio status`, `rodizio fila`, `rodizio gastos --mes` ou `rodizio tarefa detalhes ID`. Responda com o estado observado. Para abrir o painel use `rodizio painel`. O orçamento mensal inclui as conversas do Hermes quando a integração está ativa. Proibir Ergo no lote impede o uso pago pelos trabalhadores. A conversa no Hermes pode consumir Ergo antes de o pedido entrar na fila. `rodizio gastos --mes` mostra também o gasto e o teto de cada conta do Google Cloud.

Se a pessoa pedir “use o Rodízio para revisar os testes deste projeto”, prepare um lote de leitura com o comando abaixo. Faça a revisão só dentro da fila. Resolva a raiz pelo diretório da sessão ou pelo nome exato do projeto na pasta de projetos da pessoa. Se houver mais de um candidato plausível, peça a escolha. Se a pessoa só pedir para consultar cotas, não crie um lote.

## Preparar trabalho

1. Confira a raiz com `git rev-parse --show-toplevel`, o commit com `git rev-parse HEAD` e as pendências com `git status --short`. O lote só recebe o commit local. Avise sobre alterações ausentes. Se o pedido depende delas, aguarde o usuário escolher o que incluir.
2. Consulte `rodizio contas --json`. Use o `id` de cada conta escolhida em `profile` para Claude e `codexProfile` para GPT, por exemplo `codex:trabalho`. Se a pessoa não especificar, proponha `principal` e `codex` para conferência no painel. Se a conta solicitada estiver ausente, informe o caminho **+ Conta GPT** ou **+ Conta Claude** no painel. Não substitua uma conta escolhida. Respeite restrições sobre uso do Ergo. Contas do Google Cloud aparecem com `provider:"gcp"`, `id` como `gcp:vertex` e o `model` da conta. Elas cobram na fatura do Google, então só entram quando a pessoa pedir aquela conta: em `codexProfile`, ou em `profile` se o `model` for `claude-opus-5-5`. A etapa roda no modelo da conta e o lote sempre espera aprovação no painel. Cadastro, teto e remoção de conta GCP são da pessoa, no painel ou no terminal interativo dela. Não rode `contas adicionar-gcp` nem `remover-gcp`.
3. Use a distribuição abaixo. Ao receber “delegue ao Codex”, mande só um rascunho pelo Rodízio, sem iniciar uma segunda execução por delegar.sh, codex exec ou subagentes. O serviço chama o executor internamente. Se faltar repositório ou uma fonte só existir em um app, explique o que falta antes de enfileirar. A fila só vê o commit, o contexto aprovado e as entregas anteriores. Sem segredos, acesso a contas externas, publicação ou produção.
4. Envie um único objeto JSON por stdin para `~/.local/bin/rodizio lote -` na raiz do projeto. Em canal remoto use `~/.local/bin/rodizio lote - --sem-painel` com o caminho absoluto do projeto. Passe dados como JSON literal, sem interpolação de shell. Informe explicitamente `ergo`. Quando o pedido não indicar se aceita gasto pago, use `false` no rascunho e deixe a escolha para o painel. Exemplo de entrada

```json
{"title":"Revisar importação","project":".","profile":"principal","codexProfile":"codex","critical":true,"context":"O importador deve preservar arquivos antigos.","ergo":false,"steps":[{"title":"Analisar entradas","prompt":"Mapeie formatos e testes de compatibilidade. Informe lacunas.","mode":"read","category":"complex","criteria":["Para cada formato cite arquivo e teste ou registre a lacuna."]}]}
```

5. Informe o identificador do rascunho. A pessoa revisa conta, permissão, agentes e custo e aprova no painel. No Telegram privado com o plugin ativado, indique `/rver ID` para a própria pessoa. No app do Claude com o servidor MCP `rodizio` ligado, a pessoa também aprova no chat: quando ela pedir, consulte `rodizio_pendencias`, mostre os itens e chame `rodizio_aprovar` uma vez por item, com o item exatamente como veio. O Rodízio pergunta no cartão do app, e a aprovação depende do clique dela. Se ela recusar, não pergunte de novo. Se o app não mostrar a pergunta, indique `rodizio painel`. Nunca gere, leia ou use códigos de aprovação. Nunca envie comandos de aprovação, simule cliques, chame rotas internas, como `/api/action` e `/mcp`, inicie `rodizio mcp` pelo terminal nem crie ou altere hooks de elicitação do Claude Code. Não refaça um lote se o navegador falhar. Use `rodizio painel` para reabrir.
6. Se pedirem uma pausa ou retomada geral, use `rodizio fila pausar` ou `rodizio fila continuar`. Pausar deixa a etapa em curso terminar. Uma tentativa interrompida com alterações precisa de revisão no painel. Para mudar o limite de entrada da máquina, use `rodizio fila memoria N` (GiB livres para começar uma etapa, de 4 a 16, padrão 10; o swap, as reservas e a proteção acompanham), `rodizio fila temperatura N` (70 a 92 °C, padrão 85) ou `rodizio fila disco N` (pressão de disco de 5 a 50%, padrão 10). Sem o número, o comando mostra o valor atual.
7. Se a pessoa pedir para cancelar, retirar da fila ou descartar um lote, consulte `rodizio fila --json` e `rodizio tarefa detalhes ID --json`. Confira título, projeto e ID completo do lote. Se o alvo estiver claro, execute `rodizio cancelar ID --json` e confirme em `rodizio tarefa detalhes ID --json` o estado `cancelled`. O agente faz o cancelamento pelo comando oficial, sem pedir clique no painel, nova aprovação ou pausa geral. Havendo dois possíveis alvos, pergunte qual é. Um pedido de consulta ou de pausa não autoriza cancelar.

O comando preserva a cópia e os relatórios. Se o lote estava rodando, confira também em `rodizio recursos --json` que ele saiu de `active` antes de assumir a tarefa em outro lugar. Após falha ou mudança de revisão, releia a fila e identifique o lote novamente. Um lote aguardando memória ou cota pode começar sozinho.

## Distribuição e validação

Use o menor número de etapas que dê para verificar. Agrupe verificações da mesma categoria. Uma tarefa pequena não precisa de planejamento e revisão separados. Para uma conferência puramente mecânica já coberta por script local, rode o script sem IA quando a pessoa não exigir a fila. Dentro da fila, peça ao executor as verificações do projeto, sem novos agentes.

Cada etapa tem `title`, `prompt` com objetivo, caminhos permitidos, restrições e verificações, `mode` (`read` ou `write` na cópia), `criteria` com 1 a 10 resultados verificáveis e uma `category`. A fila resolve o modelo e o esforço.

- `triage` para extração simples de baixo risco, somente leitura com Luna alto.
- `routine` para programação e consolidação cotidiana com Sol médio.
- `visual` para imagens e telas já disponíveis na cópia com Terra médio.
- `complex` para arquitetura, bugs complexos e revisão técnica com Astra alto.
- `strategy` para decisões sensíveis e criação que exigem Opus 5.5 alto.

Inclua as regras pertinentes, fontes e exemplos já aprovados em `context` sem copiar vaults, históricos ou dados privados. Marque `critical:true` em entregas críticas, decisões sensíveis e pedidos de revisão final do Opus. A fila acrescenta essa revisão e aguarda o Opus se necessário. Não crie a etapa de revisão manualmente. Máximo de 39 etapas nesses casos, 40 nos demais. Só triagem de leitura não crítica com Luna pode ter contingência paga, mediante autorização explícita por lote. Se nem a triagem puder ir ao Ergo, marque a própria etapa como crítica ou deixe o lote sem Ergo.

Em toda etapa `write` do Codex, declare em `checks` os testes dirigidos que provam a mudança, com `services:["postgres"]` quando o teste usa banco, e em `manual` o que só outro ambiente comprova. Sem `checks`, a etapa depende de validação externa e não termina sozinha. O formato está em `FILA.md`, seção Verificações declaradas. Para um lote parado sem verificações, use `rodizio verificacoes LOTE ETAPA arquivo.json`. Não inclua no plano critérios que este computador não pode cumprir: eles vão para `manual`.

Leia o estado antes de anunciar conclusão. Informe pendências, falhas, evidências, caminho do relatório e o que ficou para conferência. Um lote concluído com edição vira o branch local `rodizio/ID` no projeto, e o motivo em `rodizio fila` diz qual branch saiu ou por que não saiu. Para um lote concluído antes dessa entrega existir, rode `rodizio entregar ID`. Push e PR desse branch esperam o sim da pessoa. Não afirme que algo foi publicado, aplicado no original ou confirmado por um modelo quando o registro só mostra o modelo solicitado.

Autores do Rodízio · MIT

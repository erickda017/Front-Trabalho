# CONTEXTO.md — Disparo de Faturas via WhatsApp

> ⚠️ **AVISO PARA QUALQUER IA (Claude, GPT, Copilot, etc.) trabalhando neste projeto:**
>
> Este arquivo existe pra dar contexto sólido e evitar retrabalho, regressões e
> "reinvenção" de features que já existem. **Toda IA que implementar uma feature nova,
> mudar uma regra de negócio, corrigir um bug não-trivial, ou alterar o formato de
> dados (banco, API, `.env`) DEVE atualizar este arquivo antes de terminar a tarefa.**
>
> Ao editar:
> - Adicione a feature/mudança na seção **"Funcionalidades implementadas"** (ou crie uma
>   subseção nova se for um módulo novo).
> - Se corrigir um bug importante, registre em **"Bugs corrigidos (histórico)"** com
>   data aproximada e causa raiz — isso evita que outra IA "corrija" o mesmo bug de
>   novo de um jeito diferente, ou reintroduza o bug original sem saber.
> - Se decidir NÃO implementar algo (e por quê), registre em **"Decisões e não-decisões"**.
> - Não apague o histórico de bugs corrigidos nem as decisões antigas — só adicione.
>
> Antes de começar qualquer tarefa, **leia este arquivo inteiro primeiro**. Ele é mais
> confiável que assumir como o sistema funciona a partir do nome dos arquivos.

---

## O que é o sistema

Ferramenta de uso pessoal para disparar faturas (PDF) via WhatsApp para uma lista de
clientes, com mensagem personalizada por pessoa. O WhatsApp usado é uma conta normal
conectada via QR Code (não é a API oficial da Meta) — ver seção de riscos abaixo.

Duas formas de gerar um disparo:
1. **Importação em massa**: sobe uma planilha (nome, telefone, nome do PDF, valor,
   vencimento, mensagem opcional) + um `.zip` com os PDFs. O sistema casa cada linha
   com o PDF certo pelo nome do arquivo, cadastra/atualiza os clientes e já monta o
   lote de disparo pronto pra iniciar.
2. **Cadastro manual**: cadastra cliente por cliente na aba Clientes, anexa PDF, e
   seleciona quem vai receber na aba Disparo.

## Stack

- **Frontend**: React 19 + Vite, 100% estático (SPA, `dist/` hospedável em qualquer
  CDN estática — Render Static Site, Vercel, Netlify, Cloudflare Pages). Sem SSR, sem
  servidor próprio. Autenticação via Supabase Auth (e-mail/senha).
- **Backend**: Node + Express + Baileys (`@whiskeysockets/baileys`, conecta no WhatsApp
  via QR Code, sem API oficial) + Supabase (Postgres pro banco, Storage pros PDFs).
  Roda no Render como Web Service. A sessão do WhatsApp é persistida na
  tabela `whatsapp_sessions` do Supabase (`backend/src/lib/
  supabaseAuthState.js`), não em disco — não precisa de Persistent Disk pra
  sobreviver a redeploys (era assim antes, mudou).
- **Banco**: Supabase Postgres. Schema em `backend/supabase-schema.sql` (idempotente,
  pode rodar de novo com segurança).

## Funcionalidades implementadas

- **Login** — Supabase Auth, e-mail/senha. Toda rota `/api/*` (exceto `/api/health`)
  exige `Authorization: Bearer <token>` válido (`backend/src/middleware/auth.js`).
  Usuário é criado manualmente no painel do Supabase (sem cadastro público).
- **Conexão WhatsApp via QR Code** — `backend/src/services/whatsapp.js`, usando Baileys.
  Status exposto em `GET /api/whatsapp/status` (`disconnected | connecting | qr |
  connected`), polling feito pelo frontend a cada 3s (`App.jsx`, no nível raiz — não
  dentro da aba Conexão — pra não "congelar" o badge/permissão de disparo se o usuário
  estiver em outra aba). Sessão persistida em disco (`WHATSAPP_SESSION_PATH`), sobrevive
  a reinícios. `POST /api/whatsapp/logout` desconecta e limpa a sessão, gerando um QR
  novo automaticamente (reinicia `startWhatsApp()` internamente).
- **Cadastro de clientes** — CRUD completo (`backend/src/routes/clientes.routes.js`):
  nome, telefone, valor, vencimento, PDF (upload separado, `POST /:id/pdf`, guardado no
  Supabase Storage bucket `faturas`). Telefone é normalizado (dígitos + código do país,
  ex: `5511999999999`) antes de salvar — ver `backend/src/lib/telefone.js`.
- **Importação em massa (planilha + zip)** — `backend/src/services/importLote.js`.
  Aceita `.xlsx`/`.xls`/`.csv`. Reconhece variações de nome de coluna (`numero`,
  `número`, `telefone`, `whatsapp`, `celular`; `nome`/`cliente`; etc — case/acento
  insensitive). Casa cada linha com o PDF do zip pelo nome do arquivo (ignora
  maiúsculas/acentos/extensão). Faz **upsert por telefone** (reimportar a mesma
  planilha atualiza em vez de duplicar). Linhas sem PDF ou sem nome/telefone ficam
  destacadas no resultado, sem travar o resto do lote. Já cria o `envio` (lote) pronto
  pra disparar, e o frontend navega automaticamente pra aba Disparo.
- **Fila/disparo de mensagens** — `backend/src/services/dispatchQueue.js`. Processa um
  `envio` por vez (lock em memória via `isRunning`), item a item:
  - Valida se o número existe no WhatsApp (`onWhatsApp`) antes de mandar — se não
    existir, marca `numero_invalido` (não tenta às cegas).
  - Delay aleatório entre mensagens (`MIN_DELAY_MS`/`MAX_DELAY_MS`).
  - Pausa longa a cada N mensagens (`BATCH_SIZE`/`BATCH_PAUSE_MS`) simulando
    comportamento humano.
  - Limite diário global (`DAILY_LIMIT`, soma de todos os envios) — ao atingir, o envio
    vira `pausado` com `retomar_em` = meia-noite (**horário de Brasília**, não do
    servidor — ver bug corrigido abaixo) e o scheduler retoma sozinho.
  - Erro inesperado no meio do disparo (ex: WhatsApp caiu) nunca deixa o envio travado
    em `em_andamento` pra sempre — vira `pausado` com `retomar_em: null` (retomada só
    manual, pelo botão "Retomar disparo").
  - `reenviarErros`: reprocessa só os itens com `status = 'erro'`, sem duplicar os que
    já foram enviados.
  - `recuperarEnviosTravados` (roda 1x na subida do servidor): se o processo morreu no
    meio de um disparo, o `envio` fica `em_andamento` no banco pra sempre (já que o
    lock em memória reseta ao reiniciar) — essa função volta esses envios pra
    `pendente`, sem risco de reenvio duplicado (só processa itens ainda `pendente`).
- **Agendamento** — campo "Agendar para" na aba Disparo. Envio fica `agendado`, o
  `scheduler.js` (`backend/src/services/scheduler.js`) checa a cada 1 minuto e dispara
  quando a hora chega. Mesmo loop também retoma envios `pausado` cujo `retomar_em` já
  passou.
- **Status de entrega/leitura + webhook** — Baileys emite `messages.update` com status
  numérico (2=entregue, 3=lido, 4=lido/áudio); o backend atualiza `envio_itens` em
  tempo real. Se `WEBHOOK_URL` estiver setado, dispara um POST (`backend/src/services/
  webhook.js`) pra cada evento relevante (disparo iniciado/concluído/pausado, mensagem
  enviada, entrega atualizada, número inválido, erro). Falha no webhook nunca quebra o
  fluxo principal (try/catch isolado).
- **Histórico por cliente** — `GET /api/clientes/:id/historico`, mostra todos os envios
  já feitos pra aquele telefone com status.
- **Frontend — abas**: Conexão, Importar, Clientes, Disparo (`frontend/src/App.jsx`).
  Estado de seleção de clientes (`selecionados`) e do lote importado (`loteImportado`)
  vivem no `App`, compartilhados entre abas Clientes/Disparo/Importar.
- **[2026-08] Pausar/cancelar um disparo em andamento** — botões na aba Disparo
  (`ProgressoDisparo`) e no painel de detalhes do lote na aba Histórico
  (`DetalhesLote`). `POST /envios/:id/pausar` (retomada só manual, depois pelo
  botão "Iniciar lote" — diferente da pausa automática por limite diário/queda
  de conexão) e `POST /envios/:id/cancelar` (interrompe de vez, não é
  retomável). Implementado em `backend/src/services/dispatchQueue.js`
  (`solicitarPausa`/`solicitarCancelamento`): se o envio está rodando NESTE
  processo, só sinaliza um `Set` em memória e o loop para com segurança depois
  do item atual (nunca no meio de um envio); se não está (ex: só está
  "em_andamento" no banco por causa de um crash anterior), mexe direto no
  banco. Cancelar também marca os itens ainda `pendente` desse envio como
  `cancelado` (novo status em `envio_itens.status`) — sem isso ficavam
  contando como "pendente" pra sempre no dashboard/histórico mesmo depois do
  lote ser interrompido.
- **[2026-08] Lote ativo sempre visível na aba Disparo** — `GET /envios/ativo`
  retorna o envio `em_andamento`/`pausado` mais recente direto do banco. A aba
  Disparo consulta isso no carregamento se não houver `envioAtivoId` guardado
  no `sessionStorage` da aba (perdido ao abrir uma aba/navegador novo, ou após
  o servidor cair e voltar) — antes disso um disparo real rodando no servidor
  ficava "invisível" pra quem abrisse o sistema de novo, só aparecia se a
  pessoa fosse manualmente procurar no Histórico.
- **[2026-08] Limite diário de disparo subido de 100 → 300** — `DAILY_LIMIT`
  em `dispatchQueue.js` e no `render.yaml` (os dois precisam ficar
  sincronizados: o `render.yaml` sobrescreve o default do código no deploy —
  ver bug corrigido abaixo).
- **[2026-08] Extrator de PIX suporta lotes grandes (até 400 PDFs / 800MB por
  requisição)** — `backend/src/routes/pix.routes.js` trocou
  `multer.memoryStorage()` por `diskStorage` (evita acumular todos os
  arquivos em RAM de uma vez, que arriscava derrubar o processo — o mesmo que
  segura a sessão do WhatsApp). Limites configuráveis
  (`PIX_MAX_ARQUIVOS`/`PIX_MAX_ARQUIVO_MB`/`PIX_MAX_TOTAL_MB`), mensagens de
  erro em PT-BR pros limites do multer, e limpeza garantida dos temporários em
  disco (`finally`). No frontend (`pix.tsx`), o upload agora é feito em lotes
  de 10 arquivos por vez (em vez de um único POST gigante) — isso dá barra de
  progresso real e contagem de sucesso/falha ao vivo, e um lote que falhar
  (timeout, queda de rede) não derruba o restante do envio.
- **[2026-08] Limpeza automática de faturas/boletos antigos (40 dias)** —
  `backend/src/services/limpezaAutomatica.js`, roda 1x por dia
  (`RETENCAO_FATURAS_DIAS`, default 40). Dois alvos: PDF anexado a um cliente
  (bucket `faturas`, contado a partir da nova coluna
  `clientes.pdf_atualizado_em` — ver migration-7) e boleto enviado pro
  Extrator de PIX (bucket `pix-extracoes`, contado a partir de
  `pix_extracoes.criado_em`). Remove do Storage e limpa/apaga a linha no
  banco; nunca apaga o cliente em si, só o PDF associado.

- **[2026-08] SUPERVISOR alinhado ao padrão do Dashboard do Operador** —
  `GET /api/supervisor/dashboard` (`backend/src/routes/supervisor.routes.js`)
  passou a devolver os mesmos blocos que o dashboard do operador já tinha
  (`dashboard.routes.js`), só que agregados de TODOS os operadores: "Faturas
  em valor" (`valor_medio`/`valor_total`/`faturas_com_valor`, via
  `resumoValoresGlobal()`) e o gráfico "Disparos por dia" dos últimos 7 dias
  (`serie_disparos_7dias`, via `serieDisparosGlobalPorDia()`) — mais os totais
  `enviados`/`falhas`/`pendentes` que já existiam por operador em
  `por_operador[]` mas não estavam somados no nível `totais`. No front
  (`frontend/src/routes/supervisor.tsx`), a aba Dashboard trocou o card de
  métrica caseiro (`CardMetrica`) pelo componente padrão `MetricCard` (mesmo
  do painel do operador, `components/shared/MetricCard.tsx`) e ganhou o
  gráfico (`recharts`, mesmo padrão de `routes/index.tsx`). As abas Clientes/
  Faturas/Disparos do Supervisor também passaram a seguir o mesmo padrão de
  estado do resto do sistema: erro com botão "Tentar novamente" (em vez de só
  mostrar a mensagem) e `EmptyState` no lugar da linha de tabela "Nenhum ...
  encontrado". A aba Clientes ganhou filtro "Com PDF"/"Sem PDF" (já existia em
  `GET /api/clientes` do operador, mas nunca tinha sido replicado em
  `GET /api/supervisor/clientes`) e uma coluna "PDF" na tabela.

- **[2026-09] Disparo "livre" (sem exigir PDF nem PIX)** — até aqui, montar um
  lote de disparo (`POST /api/envios`) sempre exigia que cada cliente tivesse
  PDF vinculado (modo padrão) ou PIX cadastrado (lote "só PIX", `enviar_pix:
  true`) — não tinha como mandar só a mensagem de texto pra cliente sem
  nenhum dos dois ainda cadastrado. Pedido explícito: às vezes o operador
  quer avisar/cobrar por texto antes mesmo de ter a fatura em mãos. Adicionado
  um terceiro modo de elegibilidade em `resolverClienteIds`
  (`backend/src/routes/envios.routes.js`), acionado por `livre: true` no
  body — todo cliente passa nesse filtro (os filtros de tag `permite_disparo`
  e `status_operador` bloqueando continuam valendo normalmente); se o
  cliente tiver PDF mesmo assim, ainda é anexado normalmente (só o modo
  "PIX" força texto puro pra todo mundo). No front (`routes/disparos.tsx`,
  "Configurações avançadas" → Anexo), o checkbox único "Enviar PDF da
  fatura" virou 3 opções (rádio): PDF / Só Pix / Livre.

- **[2026-09] Lista quem ficou fora do disparo, por nome** — pedido do operador:
  "colei uma lista crua de clientes pra disparo, mesmo achando cliente
  cadastrado, se tiver UM ÚNICO cliente sem PDF fica barrando o disparo. (...)
  quero fazer o disparo independente de ter outro cliente inelegível, se não
  tiver fatura em um, me lista quem não tem que eu verifico depois, e deixa em
  um grupo FORA do disparo". Investigando: `resolverClienteIds`
  (`backend/src/routes/envios.routes.js`) **já não bloqueava** o lote inteiro
  por 1 cliente sem PDF/PIX -- só quando NINGUÉM sobrava elegível (`if
  (!clienteIdsFinal.length)`) é que retornava erro. O que realmente faltava:
  o front só recebia uma CONTAGEM (`ignorados_sem_pdf`/`ignorados_por_tag`),
  nunca o nome de quem ficou de fora -- o operador não tinha como saber quem
  verificar sem caçar cliente por cliente na tela de Clientes. Agora
  `resolverClienteIds` também devolve `semPdfDetalhe`/`bloqueadosPorTagDetalhe`
  (`{ id, nome, telefone, motivo }` de cada um), propagados por `POST /envios`
  como `ignorados_sem_pdf_detalhe`/`ignorados_por_tag_detalhe` (inclusive no
  erro 400 de "nenhum cliente elegível", pro front poder listar quem mesmo
  quando o lote inteiro não sai). No front (`routes/disparos.tsx`), o aviso
  que só mostrava "3 sem PDF vinculado ficaram de fora do lote" virou um card
  próprio (`AvisoForaDoDisparo`) listando nome + motivo de cada um, separado
  da lista de destinatários do lote em andamento -- o "grupo fora do disparo"
  pedido. Fica visível até o operador fechar (X) ou até criar outro lote.

- **[2026-09] [branch `feature/identificacao-por-contrato`, ainda não
  mergeada] Contrato como identificador principal nos "casamentos" por
  nome.** Todo fluxo que acha um cliente já cadastrado a partir de um texto/
  nome de arquivo (Importar Pagos, Extrator de PIX, upload de fatura avulsa)
  usava só o NOME e pegava o PRIMEIRO cliente que batesse -- dois clientes
  de mesmo nome (pessoas diferentes, contratos diferentes) tinham risco real
  de conflito (marcar o errado como pago, anexar o PDF/PIX de um na conta do
  outro). `backend/src/lib/nomeMatch.js` ganhou `casarCliente({ nome,
  arquivo, numeroContrato, clientes })`: contrato é o critério PRINCIPAL
  quando disponível (bate exato com `numero_contrato`, nem olha pro nome);
  nome só resolve sozinho se for inequívoco (exatamente 1 candidato) --
  ambíguo não adivinha mais, vira `status: 'ambiguo'`.
  `casarClientePorNome`/`casarClientePorArquivo` (usados por vários fluxos)
  viraram wrappers finos disso, mesma assinatura de sempre. `POST
  /clientes/importar-pagos` passou a extrair também o contrato do texto
  colado (`extrairNomesEContratosDeListaCrua`, nova em
  `lib/parseListaClientes.js` -- antes só `extrairNomesDeListaCrua`, que
  descartava o contrato) e usar `casarCliente` com ele; resposta ganhou
  `ambiguos` (nome bateu com 2+ clientes, sem contrato pra desempatar),
  mostrado separado de `nao_encontrados` no diálogo "Importar clientes
  pagos" (`routes/clientes.tsx`), orientando a recolar com o contrato.
  `lib/pixPersistencia.js` (`resolverClientePix`, usado pelo Extrator de PIX
  no servidor e por `POST /boletos/salvar-pix`) trocou `.limit(1)` (pegava
  qualquer um dos candidatos do ILIKE) por exigir exatamente 1 candidato.
  Frontend `lib/clienteMatch.ts` (espelho do backend, usado por Extrator de
  PIX e planilha de PIX do Supervisor) ganhou a mesma correção de
  ambiguidade. **Escopo desta rodada**: só os "casamentos" por nome -- a
  identidade do cliente no BANCO continua sendo `(usuario_id, telefone)`
  (upsert/duplicidade não mudou).

- **[2026-09] [branch `feature/identificacao-por-contrato`, ainda não
  mergeada] Rodada de correções a partir de auditoria técnica completa**
  (5 frentes: backend, banco de dados, frontend, UX/identidade,
  segurança/infra). Achados críticos e importantes corrigidos nesta rodada:
  - **Segurança**: proxy de arquivos (`arquivos.routes.js`) não conferia
    dono do path -- corrigido; upload de anexo do chat sem sanitizar nome
    de arquivo -- corrigido; rate limiting básico adicionado em toda a API
    (geral + limite apertado nas rotas de disparo/importação/upload); webhook
    de saída ganhou assinatura HMAC-SHA256 (`X-Webhook-Signature`).
  - **Banco de dados**: `numero_contrato` ganhou unique parcial por
    operador + `casarCliente` tratando duplicata de contrato como ambíguo
    (mesmo cuidado que já existia pra nome); `envio_itens.message_id`
    ganhou índice único parcial (hot path de status do WhatsApp); cascade
    delete de cliente agora registra em auditoria quantos
    `envio_itens`/`tratativas` foram junto (migration-22).
  - **Backend**: removido `lib/estrategia.js` (código morto e quebrado);
    wrapper de erro de upload (413 amigável) padronizado em
    clientes/faturasPendentes/chat, igual importacao/pix já tinham.
  - **Frontend**: `GET /clientes` agora pagina de verdade (`{itens, total}`)
    -- antes truncava silenciosamente acima de 1000; `api.d.ts` sincronizado
    com `api.js` (removidos 3 métodos fantasma, `api.chat.*` tipado
    corretamente com `Conversa`/`Mensagem` movidos pra `lib/types.ts`);
    removida rota órfã `/conexao` (modelo de 1 slot desatualizado,
    substituído por `/conexoes`).
  - **UX/produto -- maior gap encontrado**: não existia NENHUMA tela pro
    operador registrar a tratativa de cobrança, mesmo o backend
    (`qualidade.routes.js`/`lib/statusOperador.js`) já existindo inteiro
    desde a migration-20 e `status_operador` já bloqueando disparo. Nova
    tela **Qualidade** (`routes/qualidade.tsx`, menu "Gestão"): cards de
    resumo (carteira/fila/tocados/resolvidos/taxa de resolução), fila de
    trabalho paginada com busca e filtro por status, e diálogo "Registrar
    tratativa" (seletor de desfecho + observação + histórico de tratativas
    anteriores do cliente). Consome `GET /qualidade/status`, `/fila`,
    `/resumo`, `POST /:clienteId/tratativa`, `GET /:clienteId/historico` --
    todos já existentes, só sem cliente nenhum até agora.
  - **Identidade**: `package.json` (front) trocado de `tanstack_start_ts`
    pra `voxcel-faturas-front`; `README.md` reescrito (antes só falava do
    editor Lovable, sem mencionar o produto).
  - Corrigidos comentários desatualizados que ainda diziam "1 sessão de
    WhatsApp, slot removido" (o produto suporta 2 slots por operador desde
    a migration-13) em `lib/types.ts` e `api.js`.
  - **Não corrigido nesta rodada** (fora de escopo/maior risco, registrado
    como achado): ~10 erros de TypeScript pré-existentes em
    `pixWorkerClient.ts`/`historico.tsx`/`supervisor.tsx` (só ficaram
    visíveis depois que `npm install` completou o `node_modules`, que
    estava parcial); mensagem de erro crua do Postgres ainda vazando em
    boa parte das rotas (só o wrapper de upload foi padronizado); nice-to-
    haves de qualidade de código (duplicações menores, acessibilidade,
    testes automatizados, naming `created_at`/`criado_em` no banco).

- **[2026-11] "Upar planilha para disparo" + modo Livre por padrão (aba
  Novo disparo, `routes/disparos.tsx`).** Ao lado de "Baixar planilha
  exemplo": o operador sobe .xlsx/.xls/.csv (colunas `nome` + `numero`;
  aceita também telefone/celular/whatsapp e `valor`), o navegador lê com
  `xlsx`, mostra prévia (válidos/repetidos/inválidos) e, ao confirmar,
  cadastra só quem ainda não existe (`POST /clientes/importar-lista`, que
  nunca duplica por telefone/contrato), recarrega a carteira e seleciona
  todos como destinatários do lote (limpa "números colados", pois lote é OU
  clientes OU números). Sem mudança de backend. Além disso, "Configurações
  avançadas" agora abre em **Livre** (antes "com PDF").

## [2026-08] Safras (FPD/SPD) e histórico consolidado

Pedido: acompanhar clientes por "safra" mensal de 60 dias (primeira fatura + segunda
fatura), a partir da lista crua de clientes (mesmo formato já reconhecido por
`backend/src/lib/parseListaClientes.js`).

- **Regra de negócio**: a safra de um cliente é o **mês/ano da data de PRAZO** da
  fatura em acompanhamento (não o mês em que o cliente foi importado). Ex.: cliente
  com prazo 24/09/2026 pertence à safra "2026-09" ("Setembro/2026"), esteja ele sendo
  trabalhado em agosto ou setembro. FPD (Fatura 1) e SPD (Fatura 2) são as duas
  faturas de ~30 dias cada que, juntas, cobrem o ciclo de ~60 dias por cliente.
- **Parser (`backend/src/lib/parseListaClientes.js`) ampliado**: até essa mudança, a
  linha "Fatura N" e a data de prazo (formato real: depois do valor, uma linha
  "— DD/MM/AAAA") eram **descartadas silenciosamente** -- confirmado escrevendo um
  teste com o exemplo de dado real antes de mexer no código. Agora extrai
  `tipo_fatura` ("Fatura 1"→"FPD", "Fatura 2"→"SPD"), `data_prazo` (ISO,
  `YYYY-MM-DD`) e `numero_contrato` (a linha de dígitos logo após o nome, que já era
  parseada por posição mas nunca guardada). 100% retrocompatível: listas sem essas
  linhas continuam funcionando exatamente como antes (campos ficam `null`).
  **Decisão consciente**: não existe "data de contrato" separada em nenhum formato de
  lista crua observado até hoje (a linha de dígitos após o nome é um número
  identificador, não uma data) -- a coluna `data_contrato` foi reservada no schema
  pra um formato futuro que eventualmente traga isso, mas fica sempre `null` por
  enquanto. Não inventei um valor pra ela.
- **Schema (`migration-19-safras-faturas.sql`)**: `clientes` ganhou `tipo_fatura`
  ("FPD"|"SPD"|null), `data_prazo` (date), `numero_contrato` (text), `data_contrato`
  (date, reservado) e a coluna **gerada** `safra` (`to_char(data_prazo, 'YYYY-MM')`
  stored) -- gerada de propósito pra nunca ficar dessincronizada de `data_prazo` sem
  precisar de trigger. A coluna `vencimento` (texto livre, já usada em
  `{{vencimento}}` na mensagem) foi mantida como estava; `data_prazo` é a fonte de
  verdade nova para cálculo/filtro por data, `vencimento` continua sendo só exibição.
  Nova tabela `safras_historico` (1 linha por usuário+safra, upsert) guarda o
  snapshot permanente das métricas.
- **`POST /clientes/importar-lista` ampliado**: persiste os 4 campos novos no upsert
  e passou a também preencher `vencimento` (formatado `DD/MM/AAAA`) a partir de
  `data_prazo` -- esse fluxo nunca preenchia `vencimento`, então `{{vencimento}}` na
  mensagem ficava sempre vazio pra quem vinha da lista crua; agora fica preenchido.
- **`GET /clientes` ganhou os filtros `?safra=` e `?tipo_fatura=`** (mesmo padrão dos
  filtros existentes `com_pix`/`sem_pdf`/etc.). **`PUT /clientes/:id` também passou a
  aceitar `tipo_fatura`/`data_prazo`/`numero_contrato`/`data_contrato`** -- adicionados
  em `CAMPOS_FATURA` (`lib/faturaPropagacao.js`), então uma edição manual propaga pro
  grupo de números vinculados igual já acontecia com `valor`/`vencimento` (migration-15).
  `safra` nunca entra nesse allowlist -- é coluna gerada, um UPDATE nela falharia.
- **Métricas de safra (`backend/src/lib/safras.js`)**: "pagou" reaproveita a tag
  "Pago" que já existe (`POST /clientes/importar-pagos`) -- não é um status novo por
  baixo. "Recebeu disparo" reaproveita a mesma contagem de
  `envio_itens.status='enviado'` já usada em `GET /clientes`/dashboard. Só a linha
  principal de cada grupo de números vinculados conta (mesmo critério de
  `dashboard.routes.js`/`supervisor.routes.js`, migration-15), pra não contar a mesma
  pessoa 2x. Também calcula uma contagem simples de "duplicidade" (nomes idênticos
  normalizados dentro da mesma safra), como alerta pro operador -- não corrige nada
  sozinho.
- **`GET /safras`, `GET /safras/:safra`, `POST /safras/:safra/consolidar`**
  (`backend/src/routes/safras.routes.js`) -- "safra" não tem tabela operacional
  própria, é uma visão sobre `clientes` (mesmo espírito de `/faturas`, que também é
  uma visão sobre `clientes`). Ver contrato completo em `README_CLAUDE_BACKEND.md`,
  seção 11.
- **Consolidação automática (`iniciarConsolidacaoSafras`, chamada em `server.js`,
  mesmo padrão de `iniciarLimpezaAutomatica`)**: roda 1x/dia, grava (upsert) em
  `safras_historico` toda safra cujo mês de prazo já passou há mais de
  `SAFRA_DIAS_FOLGA_FECHAMENTO` dias (default 75 -- cobre o ciclo de ~60 dias
  FPD+SPD com folga). **Importante**: hoje o sistema **não apaga clientes** (só PDFs,
  ver `limpezaAutomatica.js` mais abaixo) -- então tecnicamente nada obrigava
  consolidar antes de uma exclusão que não existe. Decidi consolidar por TEMPO
  mesmo assim (não atrelado a nenhum evento de exclusão), pra que o histórico já
  fique protegido e disponível via `GET /safras` independentemente de qualquer
  mudança futura na política de retenção de `clientes` -- é a interpretação mais
  segura de "antes que esses dados sejam eliminados" dado que a exclusão de fato
  ainda não existe. Se um dia `clientes` passar a ser apagado de verdade, esse job
  já garante que a safra correspondente foi consolidada bem antes disso acontecer.
- **Frontend**: `src/lib/types.ts` ganhou os campos novos em `Cliente` + tipo
  `SafraResumo`; `src/api.js` ganhou `api.safras.*`; a tela `/importar` (conversor de
  lista crua) mostra as colunas "Fatura" e "Prazo" no preview; nova tela `/safras`
  (`src/routes/safras.tsx`, item de menu novo em `AppShell.tsx`) lista as safras com
  os totais acima, incluindo as já arquivadas (só no histórico).
- **Não fiz** (fora do escopo do pedido, risco desnecessário): não toquei em
  `services/importLote.js` (fluxo de planilha+zip) -- esse fluxo tem sua própria
  lógica de colunas (`nome`/`telefone`/`valor`/`vencimento`) e não recebe uma "lista
  crua" no formato que `parseListaClientes.js` entende; se um dia a planilha também
  precisar trazer fatura/prazo, dá pra reconhecer uma coluna `fatura`/`prazo`
  seguindo o mesmo padrão de `nome`/`telefone`, mas não implementei isso agora pra
  não arriscar regressão num fluxo já usado em produção sem necessidade.

### Ativação Chip (campanha nova, em paralelo à de cobrança) — 2026-09

- **O que é**: o sistema foi criado originalmente pra uma campanha de
  cobrança (disparo de fatura). Passou a rodar, EM PARALELO, uma segunda
  campanha -- ativação de chip da operadora -- com clientes, planilha,
  disparo e chat **separados** da carteira de cobrança que continua ativa. O
  mesmo telefone pode existir nas duas campanhas como cadastros distintos.
- **Arquitetura escolhida** (ver `docs/superpowers/specs/2026-09-10-ativacao-chip-design.md`
  no repo do backend): reaproveitar `clientes`/`envios`/`conversas` com uma
  coluna `campanha` (`'cobranca'` | `'chip_ativacao'`, default `'cobranca'`),
  em vez de tabelas paralelas dedicadas -- decisão consciente de menor
  mudança possível agora; uma migração mais robusta pode vir no futuro se o
  volume justificar. Ver `Backend-Trabalho/migration-25-ativacao-chip.sql`.
- **Banco**: `clientes` ganhou `campanha` + campos exclusivos de chip
  (`operadora`, `os_numero`, `cpf`, `cidade`, `bko_responsavel`, `vendedor`,
  `telefone_2`, `telefone_3` -- planilha de chip traz até 3 telefones por
  cliente). `conversas` ganhou `campanha`; o índice único de telefone (tanto
  em `clientes` quanto em `conversas`) passou a incluir `campanha` -- **todo
  upsert de `clientes` no código usa `onConflict: 'usuario_id,telefone,campanha'`**,
  nunca mais só `'usuario_id,telefone'`. `envios` ganhou `campanha`.
  `envio_itens` ganhou `telefone_usado` (qual dos 3 telefones respondeu de
  verdade no WhatsApp).
- **Disparo**: cliente de chip não tem PDF/Pix (conceitos que não existem
  nessa campanha) -- elegibilidade é sempre "livre". O disparo tenta
  `telefone` → `telefone_2` → `telefone_3` em sequência até achar um que
  exista no WhatsApp (ver `dispatchQueue.js`, `enviarItem`).
- **Chat**: como o mesmo telefone pode existir nas duas campanhas, uma
  mensagem de ENTRADA que não sabe de qual campanha é (WhatsApp não manda
  esse dado) cai na conversa com atividade mais recente entre as duas; sem
  nenhuma conversa ainda, a campanha nasce a partir do cadastro em `clientes`
  (só numa campanha = usa essa; nas duas ou nenhuma = `'cobranca'`, default
  seguro). Mensagem de SAÍDA (disparo ou resposta manual) sempre sabe a
  campanha de contexto, nunca ambígua. Ver `chatIngest.js`.
- **Status/tratativa de chip**: reaproveita a mesma tabela `tratativas` e
  coluna `clientes.status_operador` que a campanha de cobrança já usa (ver
  "Qualidade" abaixo), com vocabulário próprio em `src/lib/statusChip.js`
  (pendente / tentativa de contato / contato estabelecido / chip ativado /
  recusado / número inválido).
- **Rota nova**: `POST /api/ativacao-chip/importar` (planilha própria:
  OPERADORA, OS, CLIENTE, CPF, cidade, BKO, VENDEDOR, TEL 1/2/3, parse
  server-side via `services/importLoteChip.js` -- sem PDF/OCR envolvido,
  diferente do fluxo de fatura). `GET /api/ativacao-chip/status`,
  `POST/GET /api/ativacao-chip/clientes/:id/status` e `.../historico` pro
  status/tratativa. CRUD de clientes de chip reaproveita as rotas normais de
  `/api/clientes` (aceitam `?campanha=chip_ativacao`).
- **Frontend**: item de menu novo "Ativação Chip" (grupo próprio na
  sidebar) com duas telas: `/ativacao-chip` (listagem/gerenciamento +
  importar planilha + status, com seleção de linhas e um disparo simplificado
  de texto direto da tabela) e `/ativacao-chip/chat` (chat separado, mesma
  UI do `/chat` normal só sem "Enviar fatura" -- não existe PDF/Pix pra
  chip). A tela de **Disparos completa não foi estendida** pra chip nesta
  primeira leva: a seleção de clientes de lá é acoplada ao estado global
  `useAppState` (usado em várias telas) -- misturar campanhas ali seria um
  risco maior que o "por enquanto" pedido, então o disparo de chip vive como
  uma ação simples e isolada dentro da própria tela de Ativação Chip.
- **[CRÍTICO] Realtime do Chat**: como `conversas` agora carrega as duas
  campanhas, a subscription do Supabase Realtime em `routes/chat.tsx`
  (lista ao vivo de conversas) precisou ganhar um filtro
  `campanha=eq.cobranca` -- sem isso, uma conversa de chip vazaria pra
  dentro da lista de chat de cobrança em tempo real. `ativacao-chip.chat.tsx`
  tem o filtro espelhado (`campanha=eq.chip_ativacao`).
- **[CRÍTICO, 2026-09] PDF/Pix parava de casar por nome depois que a chip
  passou a ter clientes de verdade** — relatado pelo usuário: "o sistema não
  tá associando os PDFs aos clientes como devia, e RODAR VERIFICAÇÃO fala que
  não funciona -- começou a acontecer depois de criar a aba de clientes que
  separa os clientes de chip". Causa raiz: dois lugares que casam um PDF/Pix
  pelo NOME do arquivo contra a tabela `clientes` nunca ganharam o filtro
  `campanha` quando a coluna foi criada -- `resolverClientePix`
  (`backend/src/lib/pixPersistencia.js`, usado por `POST /pix/extrair-servidor`
  e `POST /boletos/salvar-pix`) e a busca de candidatos em `POST
  /faturas/avulsas` (`backend/src/routes/faturasPendentes.routes.js`). Os dois
  já tratavam "2+ clientes com nome parecido" como AMBÍGUO de propósito (nunca
  chuta, ver comentário em `lib/nomeMatch.js`) -- só que antes da chip existir
  isso só acontecia com duas pessoas reais de nome igual na mesma carteira
  (raro). Depois que a chip ganhou clientes próprios, o MESMO cliente (nome
  igual) frequentemente existe cadastrado nas duas campanhas -- e um cliente
  de chip (que nunca tem PDF/Pix, ver acima) virava um segundo candidato
  fantasma no ILIKE, tornando o casamento ambíguo pra sempre, mesmo com o
  cliente de cobrança certo já cadastrado. "Rodar verificação" (aba Pix,
  reextrai Pix de quem tem PDF mas ainda não tem Pix) não "quebrava" com erro
  -- só não tinha o que processar, porque o PDF/Pix nunca tinha sido gravado
  no cliente certo pra começar. Corrigido adicionando `.eq('campanha',
  'cobranca')` nas duas queries (Pix/PDF é conceito exclusivo de cobrança).
  De brinde, `POST /clientes` só chama
  `associarPendentesAoCliente`/`associarPixPendenteAoCliente` (lib/faturasPendentes.js
  e lib/pixPersistencia.js -- fecham pendência quando o cliente certo aparece
  depois) quando o cliente criado é `campanha === 'cobranca'`, pra um cliente
  de chip recém-criado nunca "roubar" um PDF/Pix pendente de um cliente de
  cobrança de nome parecido que ainda nem existia.

### Painel de Exclusão em massa (só supervisor) — 2026-09

- **O que é**: aba nova "Exclusão" em `/supervisor` (só quem tem
  `role=supervisor`) pra apagar em massa, por critério, em vez de 1 registro
  de cada vez. Pedido explícito: "apagar um grupo de PDFs... deve aparecer
  em lista oque mais está ocupando espaço no banco... apagar esse grupo de
  PDFs de tal safra ou FPD ou SPD ou pagos ou deletar histórico de
  mensagens". Ver
  `Backend-Trabalho/docs/superpowers/specs/2026-09-10-painel-exclusao-design.md`.
- **Medição de espaço**: por CONTAGEM de linhas/arquivos (não bytes reais —
  o sistema nunca guardou tamanho de arquivo em byte nenhum lugar, e somar
  via Storage API sob demanda seria lento). `GET /api/supervisor/exclusao/resumo`
  varre 4 critérios com um filtro natural cada e devolve tudo numa lista só,
  ordenada do maior pro menor.
- **4 critérios (v1)**, cada um com escopo de exclusão diferente:
  `pdfs_por_safra`/`pdfs_por_tipo_fatura` (só o ARQUIVO some,
  `pdf_path`/`pdf_url`/`pdf_atualizado_em` viram null — cliente sobrevive,
  mesmo efeito da limpeza automática de 40 dias só que sob demanda);
  `clientes_por_tag` (cliente INTEIRO, cascade já existente cuida de
  `envio_itens`/`tratativas`/`cliente_tags` — casa por NOME da tag,
  case-insensitive, cobrindo todos os operadores de uma vez);
  `historico_mensagens` (conversas inteiras, mensagens cascadeiam — filtro
  por campanha cobrança/ativação chip + idade opcional). Catálogo em
  `Backend-Trabalho/src/lib/exclusaoCriterios.js`.
- **Salvaguardas obrigatórias** (ação irreversível em massa): preview
  sempre antes (`POST /:criterio/preview`, nunca apaga nada, mostra
  contagem exata + amostra de até 5 itens); confirmação por texto — precisa
  digitar literalmente "APAGAR", validado tanto no frontend quanto **no
  backend** (`POST /:criterio/executar` rejeita qualquer outra coisa em
  `confirmacao`); auditoria em `auditoria_exclusoes` com **uma linha resumo
  por operação** (não uma por item apagado, pra não inundar a tabela numa
  exclusão de milhares de linhas) — `{criterio, filtro, total_apagado,
  amostra_ids}`.
- **Acesso**: só supervisor (`requireSupervisor`, mesmo middleware de
  `/api/supervisor/*`) — decisão consciente do brainstorm, dado o risco de
  uma ação destrutiva em massa; operador comum não vê a aba nem tem acesso
  à rota.
- **Frontend**: componente próprio
  `Front-Trabalho/src/components/supervisor/PainelExclusao.tsx` (não dentro
  de `routes/supervisor.tsx`, que já estava grande) — lista "o que mais
  ocupa espaço" clicável + formulário manual pra um filtro que não apareceu
  na lista, os dois levando ao mesmo fluxo de preview → digitar "APAGAR" →
  confirmar.

### Selecionar destinatários de disparo por lista colada — 2026-09

- **O que é**: na aba Disparo (Etapa 1, Destinatários), botão "Colar lista"
  além do fluxo normal de selecionar clientes na tela Clientes. Pedido
  explícito: usar a MESMA lista crua já usada em "Converter lista crua"
  (Importar) e "Importar clientes pagos" (Clientes), mas aqui pra identificar
  quem já está cadastrado e montar o lote de disparo direto, sem precisar
  caçar cliente por cliente.
- **Backend**: `POST /api/clientes/identificar-lista` (`clientes.routes.js`).
  Reusa o parser (`extrairNomesEContratosDeListaCrua`, ver
  `lib/parseListaClientes.js`) e o casamento por contrato/nome (`casarCliente`,
  ver `lib/nomeMatch.js`) — **sem nenhum efeito colateral**: não cria cliente,
  não aplica tag, não cancela item pendente, não sugere promoção de safra
  (é isso que diferencia de `/importar-pagos`, que faz a mesma
  extração+casamento só que serve pra marcar como "Pago"). Devolve
  `encontrados`/`nao_encontrados`/`ambiguos`, escopado a
  `campanha = 'cobranca'` (mesma carteira que a aba Disparo sempre usa —
  sem esse filtro um cliente de Ativação Chip podia "casar" aqui e depois
  sumir silenciosamente do lote, já que o envio da aba Disparo é sempre da
  campanha cobrança). O loop de casamento em si (`casarParesComClientes`) foi
  extraído pra `lib/nomeMatch.js` e reusado por `/importar-pagos` também —
  mesmo comportamento de antes, só sem duplicar o código do loop.
- **[2026-09] Ambíguo aqui inclui todos, não exclui** — feedback do operador
  logo após o primeiro deploy: "alguns nomes bateram com mais de um
  cliente... só preciso do disparo batendo com nome" — diferente de
  `/importar-pagos` (nunca adivinha, porque marcar o cliente ERRADO como
  pago é caro), aqui o risco de mandar mensagem de cobrança pra alguém a
  mais é bem mais barato, então o pedido foi inverter o padrão. Adicionado
  `casarParesComClientes(pares, clientes, { incluirTodosOsAmbiguos: true })`
  (opt-in, `/importar-pagos` continua sem passar a flag, comportamento
  intocado): quando um nome bate com 2+ clientes e não tem contrato pra
  desempatar, TODOS os candidatos entram em `encontrados` (marcados
  `ambiguo: true`), em vez de ficar de fora esperando o operador colar o
  contrato. `ambiguos` no response deixou de significar "excluído" e passou
  a ser só um resumo informativo (os candidatos já estão em `encontrados`).
- **Frontend**: `ColarListaDialog` em `routes/disparos.tsx`. Cola o texto →
  identifica → mostra os encontrados (com telefone, pra conferir — os
  resolvidos por nome ambíguo aparecem marcados "(nome ambíguo)") + aviso
  informativo de quais nomes bateram com 2+ clientes (todos incluídos) e
  quais não foram encontrados → "Adicionar ao lote" mescla os `cliente_id`
  encontrados no `selecionados` global (`useAppState`, o mesmo estado que a
  seleção manual da tela Clientes usa) sem apagar quem já estava
  selecionado. Depois disso o operador segue o fluxo normal de Disparo
  (mensagem/variações/agendamento/modo PDF-Pix-Livre) exatamente como se
  tivesse selecionado manualmente.

### Disparo com FOTO anexada (nível do lote) — 2026-09

- **O que é**: o disparo simplificado da aba **Ativação Chip**
  (`DispararDialog` em `routes/ativacao-chip.index.tsx`) ganhou um campo
  opcional "Foto" — anexa UMA imagem que sai junto do texto em **todas** as
  mensagens do lote inteiro. Diferente do PDF (por cliente, em
  `clientes.pdf_path`), pedido explícito pra essa campanha especificamente:
  cliente de Ativação Chip nunca tem fatura cadastrada (o conceito nem
  existe ali), mas o operador precisa poder mandar uma imagem (print de
  instrução, propaganda etc) junto da mensagem mesmo assim.
- **[2026-09] Só existe na aba Ativação Chip, de propósito** — a primeira
  versão desta função tinha sido colocada na tela de Disparo normal (a de
  Safra/cobrança), mas o pedido do operador foi explícito: "a opção de
  disparo com foto deve ficar na aba de chip, não em clientes de Safra".
  Removida de `routes/disparos.tsx` (Etapa 3/`EtapaFoto`, aviso no diálogo
  de confirmação, miniatura em `ProgressoDisparo`) e movida pra dentro do
  `DispararDialog` da Ativação Chip — mesmo motivo de fundo que fez a foto
  existir: só faz sentido pra campanha sem PDF.
- **Banco**: `migration-26-disparo-foto.sql` — `envios.foto_path`,
  `envios.foto_mimetype`, `envios.foto_nome` (todas nullable). Colunas em
  `envios`, não em `clientes` — o suporte no backend é genérico por campanha
  (não fica preso a `chip_ativacao`), só o frontend restringe onde o campo
  aparece.
- **Backend**: dois pontos em `routes/envios.routes.js`:
  - `POST /envios/anexo-foto` (multipart, campo `foto`, só imagem, limite
    10MB) — sobe o arquivo pro bucket `CHAT_BUCKET` (`chat-midia`, path
    `<usuarioId>/disparo/...`, mesma convenção de segurança do restante do
    chat) e devolve `{ foto_path, foto_mimetype, foto_nome, foto_url }`.
    Existe separada de `POST /envios` porque a tela monta o lote localmente
    ANTES de criar o envio de verdade (sem `envio.id` ainda pra vincular um
    upload) — o path devolvido aqui só é persistido quando o lote é
    efetivamente criado.
  - `POST /envios` (criação do lote) passa a aceitar `foto_path`/
    `foto_mimetype`/`foto_nome` no corpo — só aceita um `foto_path` que
    comece com `${usuarioId}/` (confirma que foi o próprio operador logado
    quem fez esse upload, não um path de outro operador colado no corpo).
  - `montarEnvioResumo` devolve `foto_url` (path do proxy, nunca a signed
    URL crua — mesmo padrão de `pdf_url`/`anexo_url`) e `foto_nome` em todo
    GET de envio (criação, busca, listagem, progresso).
- **Disparo de verdade**: `services/dispatchQueue.js` (`enviarItem`) — quando
  o envio tem `foto_path`, assina uma URL do Storage e manda via
  `enviarMensagemComAnexo` (a mesma função que o Chat já usa pra anexo de
  imagem/áudio/documento, ver `services/whatsapp.js`) com a mensagem como
  legenda. **A foto do lote tem prioridade sobre o PDF do cliente** — o
  WhatsApp só aceita 1 anexo por mensagem (na prática nunca conflita de
  verdade, já que cliente de Ativação Chip não tem PDF). `envio.enviar_pix`
  (modo "só Pix", que a Ativação Chip nunca usa) continua forçando texto
  puro sem anexo nenhum, foto incluída. O envio também é registrado no
  histórico do Chat (`registrarMensagemSaida`, `tipo: 'imagem'`) igual ao
  PDF já era, pra o histórico ficar completo.
- **Frontend**: dentro de `DispararDialog` (`routes/ativacao-chip.index.tsx`)
  — botão "Escolher foto" chama `api.envios.enviarFoto(arquivo)` na hora
  (upload imediato, antes do lote existir), mostra miniatura (`PreviaFoto`,
  mesmo padrão de `MidiaProtegida` do Chat: busca o Blob autenticado, nunca
  usa o path do proxy direto como `src`) e nome do arquivo, com botão
  remover. Estado da foto reseta depois de disparar com sucesso.
- **Limitação aceita conscientemente**: se o operador subir uma foto e
  fechar o diálogo sem disparar, o arquivo já enviado ao Storage fica órfão
  — sem custo prático (imagem pequena, mesmo risco de qualquer upload
  abandonado) e sem rotina de limpeza dedicada por enquanto.

### Filtro por DATA DE CADASTRO na tela de Clientes — 2026-09

- **O que é**: em "Mais filtros" (aba Clientes, carteira de cobrança), novo
  par "Adicionado de" / "até" (`<input type="date">`, mesmo padrão do
  filtro de vencimento existente) — filtra pelo dia em que o cliente foi
  cadastrado no sistema, não pela data de vencimento da fatura. Pedido
  explícito: "se eu adicionei 20 dia X eu posso filtrar por esse dia";
  escolher o mesmo dia nos dois campos filtra só aquele dia específico.
- **Não precisou de mudança nenhuma no backend** — `clientes.created_at`
  (coluna `timestamptz`, existe desde o schema base) já vinha em toda
  resposta de `GET /clientes` (`select('*')`), só nunca tinha sido exposto
  no tipo `Cliente` do frontend nem usado em filtro nenhum.
- **[2026-09] Cuidado de fuso horário que quase virou bug** — diferente de
  `vencimento`/`data_prazo` (colunas `date` puras, sem hora), `created_at`
  é `timestamptz` e sempre vem em UTC (ex: `"2026-09-15T01:30:00.000Z"`).
  Um cliente cadastrado às 22h30 em São Paulo (UTC-3) gera um timestamp com
  o dia SEGUINTE em UTC — se o filtro só lesse os dígitos do texto (como
  `paraIso`/`parseDataFlexivel` fazem, correto pra `date` puro), um cliente
  adicionado à noite apareceria filtrado no dia errado. Corrigido com uma
  função nova, `paraIsoDataHora` (`lib/dataBr.ts`), que usa o `Date` nativo
  pra converter o instante UTC pro fuso do NAVEGADOR antes de ler ano/mês/dia
  (assume operador no fuso do Brasil, mesma premissa que o resto do sistema
  já assume — ver `lib/telefone.js`) — `paraIso` continua reservada pra
  colunas `date` puras, as duas funções não devem ser usadas uma no lugar da
  outra.
- **Frontend**: `Cliente.created_at?: string | null` novo em `lib/types.ts`;
  estado `cadastradoDe`/`cadastradoAte` em `routes/clientes.tsx`, mesmo
  critério de "cliente sem essa data não some do filtro" que o filtro de
  vencimento já usa (dado antigo raro sem `created_at` continua aparecendo
  em vez de ser excluído por engano). Entra também no botão "Limpar" dos
  filtros avançados e nas dependências dos `useMemo`/`useEffect` de
  paginação, mesmo padrão dos filtros de data já existentes.
- **[2026-09] Estendido pra Ativação Chip também** — pedido de seguida:
  "faz o de chip ter também esse filtro de seleção". Como a lista dessa
  campanha é paginada NO SERVIDOR (`GET /clientes?campanha=chip_ativacao`,
  ver `routes/ativacao-chip.index.tsx`), diferente da tela de cobrança que
  carrega tudo e filtra em memória, aqui o filtro teve que virar de verdade
  um parâmetro de query no backend, não só lógica client-side:
  - `GET /clientes` (`clientes.routes.js`) ganhou `cadastrado_de`/
    `cadastrado_ate` (regex valida `YYYY-MM-DD`, ignora silenciosamente se
    vier mal-formado) — monta `created_at >= '<data>T00:00:00-03:00'` /
    `<= '<data>T23:59:59.999-03:00'` direto (Brasil não observa horário de
    verão desde 2019, mesma premissa fixa de `-03:00` que
    `dispatchQueue.js` já usa) — mais simples que fazer o front converter
    fuso feito em `paraIsoDataHora`, já que aqui é o Postgres quem compara,
    não o `Date` do navegador. Filtro é genérico por campanha (funciona
    igual pra cobrança também, se algum dia precisar).
  - Frontend: mesmo par "Adicionado de"/"até" ao lado da busca em
    `AtivacaoChip` (`routes/ativacao-chip.index.tsx`), reseta a página pra 1
    ao mudar (mesmo comportamento da busca por nome ali), entra na
    `queryKey` do React Query pra recarregar a lista.

### Pix direto na planilha oficial (Google Sheets) — 2026-10

- Botão **"Atualizar Pix na planilha"** em `/pix` (operadores) e Supervisor → Planilha de
  PIX (`src/components/shared/ResumoPlanilhaPix.tsx`). Manual, sem agendamento (uso
  ~1x/mês no fechamento). Envia os Pix de **todos** os operadores (decisão do supervisor).
- Fluxo: front → `POST /api/integracao/planilha/atualizar` (login normal;
  `backend/src/routes/integracaoPlanilha.routes.js` + `lib/planilhaIntegracao.js`) →
  backend junta `pix_extracoes` com OS (mesma fonte de `/supervisor/extracoes-pix`) e faz
  POST pro **Apps Script publicado como App da Web** dentro da planilha
  (`integracoes/google-sheets/PixPlanilha.gs`, guia em `LEIAME.md`) → script casa e preenche
  → devolve o mesmo resumo do upload manual.
- **Sem Google Cloud**: o App da Web roda com a conta Google de quem implantou.
  Variáveis no Render: `PLANILHA_WEBAPP_URL` (só aceita `script.google.com`) e
  `PLANILHA_CHAVE_INTEGRACAO` (≥ 20 caracteres, a MESMA salva no script). Sem elas: 503
  "não configurada". Um clique por vez no servidor (409) + LockService no script.
- Script: mesma regra de `casarPlanilhaPix.ts` (paridade testada com a planilha real: 2048
  linhas, 0 diferenças). Só escreve em célula vazia (relê a aba antes de escrever), copia
  o formato da coluna vizinha pra "COD PIX" nova, registra na aba **Log Pix**.
- **Bug corrigido junto (site e script)**: rodar de novo numa planilha já processada
  criava OUTRA coluna "COD PIX" (a coluna "COD PIX" original com "PAGO…" era descartada e
  a nova não era reconhecida). Agora, entre as colunas com nome de Pix, usa a 1ª que só
  tem Pix ou está vazia.
- Testes: `integracoes/google-sheets/PixPlanilha.check.mjs` (Google simulado),
  `backend/src/lib/planilhaIntegracao.test.js`, `casarPlanilhaPix.check.ts`.

### Disparo para números colados, sem cadastro — 2026-10

- Tela Disparos → Etapa 1 → **"Colar números"**: só a lista de WhatsApp (1 por linha
  ou separados por vírgula, qualquer formatação), sem nome e sem criar cliente. Prévia na
  tela (válidos / inválidos / repetidos) com `src/lib/telefonesAvulsos.ts`.
- Backend: `POST /api/envios` com `telefones: string[]` (`lib/telefonesAvulsos.js`
  revalida/normaliza/deduplica; limite 5000). Cada número vira um `envio_itens` com
  **`cliente_id = null`** e o número em **`telefone_usado`** (coluna já existente desde a
  migration-25 — **sem migration nova**). `dispatchQueue.enviarItem` trata item sem cliente
  como contato mínimo `{ nome: '', telefone }`.
- **Decisão:** não cria cliente "fantasma" (poluiria carteira, dashboard, safras). Lote é
  OU de clientes OU de números (não mistura). Modo "só Pix" é recusado pra números (não
  têm Pix); `{{nome}}`/`{{valor}}`/`{{vencimento}}`/`{{pix}}` saem vazios (a tela avisa).
  Foto do lote funciona; PDF não (não há cliente). Histórico/progresso mostram "Número
  avulso" + o número; busca nos itens acha pelo número.

### Planilha de PIX do supervisor por OS + nome + vencimento — 2026-10

- Operador sobe PDFs **ou .zip** em `/pix`. Pix vem do QR lido no navegador; pro Worker
  (`processo-de-pdf`, limite 1MB) vai **só um JPEG com a faixa do topo + a do rodapé**
  da pág. 1 (ou 2, quando a 1ª é propaganda) — `recortarCabecalho` em
  `src/lib/pixWorkerClient.ts`. Worker devolve também `codigo` ("Código" do cabeçalho,
  ex `010/022067040`) e `nome`. Grava em `pix_extracoes` (colunas `codigo`, `nome` —
  `backend/migration-27`) **mesmo sem cliente cadastrado**.
- Supervisor (aba "Planilha de PIX") busca `GET /api/supervisor/extracoes-pix` (todas as
  extrações com código, qualquer operador/safra) e preenche a linha só quando OS == código
  (sem prefixo/zeros) **e** CLIENTE ~ nome do PDF/arquivo **e** VENCIMENTO == vencimento do
  PDF (`src/lib/casarPlanilhaPix.ts`; self-check `casarPlanilhaPix.check.ts`). Todas as abas;
  cabeçalho procurado nas 15 primeiras linhas; apelidos (`Nº OS`, `Nome do Cliente`,
  `Dt. Venc.`...); aba sem as 3 colunas (ex. `PROC`) é listada como ignorada; não
  sobrescreve célula PIX preenchida; cria `COD PIX` se faltar; preserva formatos.
- **[2026-11] Cabeçalhos do formato novo da planilha mãe** (`NR_CONTRATO`, `DT_INSTALACAO`,
  `DAT_VENCIMENTO`, `CPF`, `NOME DO CLIENTE`, `Valor`, `STATUS ENNY`, `DAT_PRAZO`, `PAGAR`,
  `BKO FPD`): `NR_CONTRATO`/`NM_CONTRATO`/`CONTRATO` agora valem como **OS** e
  `DAT_VENCIMENTO`/`DATA VENC…` como **VENCIMENTO** (`COL_OS`/`COL_VENC` em
  `casarPlanilhaPix.ts` **e** no `PixPlanilha.gs` — manter os dois iguais; o script precisa
  ser reimplantado no Google). `DAT_PRAZO` (prazo ≠ vencimento) continua **não** sendo usado
  no casamento: o Pix é casado pelo vencimento do PDF. Teste: `casarPlanilhaPix.check.ts`.
- **Decisão:** não casa mais só por nome — OS sozinha ou nome sozinho trazem Pix de outro
  mês/homônimo (cobrança errada). Na dúvida a célula fica vazia ("divergentes").
- Upload solto (`/faturas/avulsas`) **não** passa pelo Worker, então não alimenta essa
  planilha — só `/pix` alimenta.

### Arquivos no Cloudflare R2 (Supabase Storage vira legado) — 2026-10

- **Antes:** 4 buckets privados no Supabase Storage (`faturas`, `chat-midia`, `avatars`,
  `pix-extracoes`); banco guarda só o **path** (`clientes.pdf_path`, `mensagens.anexo_path`,
  `envios.foto_path`, `perfis.avatar_path`, `faturas_pendentes.pdf_path`,
  `pix_extracoes.storage_path`). Front nunca fala com o Storage: lê pelo proxy autenticado
  `GET /api/arquivos/:bucket/*` (confere dono) e o disparo/chat manda URL assinada pro Baileys.
- **Agora:** `backend/src/lib/armazenamento.js` — adaptador com a MESMA interface do
  `supabase.storage.from()` (upload/download/remove/move/createSignedUrl/list); os 12
  arquivos que usavam `supabase.storage` só trocaram o prefixo. Chave no R2 =
  `<bucket>/<path>` (o mesmo path do banco — **nenhuma coluna nova, nada muda no front**).
  - Escrita → R2 quando `R2_ACCOUNT_ID`/`R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`/
    `R2_BUCKET_NAME` existem; sem elas, Supabase (deploy sem env não quebra).
  - Leitura/URL assinada → R2; se não estiver lá, Supabase (arquivos antigos seguem
    abrindo). URL assinada do R2 com teto de 1h (proxy usa 60s, disparo 600s).
  - Delete → nos dois. Move → copy+delete no R2 (ou move no legado).
  - Mimetype executável (html/svg/xml/js) é gravado como `application/octet-stream`
    (o front abre arquivo como `blob:` na origem do app).
- **Migração:** `node scripts/migrarStorageParaR2.js` (simula) / `--executar` (copia,
  confere tamanho, idempotente) / `--verificar` (exit 1 se algo não confere). **Nunca apaga
  o Supabase.** Depois de `--verificar` OK: `STORAGE_LEGADO_SUPABASE=false` e só então
  pensar em esvaziar os buckets antigos (manual, no painel).
- Testes: `src/lib/armazenamento.test.js` (sem rede). Integração (S3 local + Supabase
  falso + rota real do proxy + script) rodada na implementação: 20/20.
- **Não feito (decisão):** upload direto navegador→R2 por presigned PUT. Os uploads
  continuam passando pelo backend (multer, limites 2–30MB por rota), que valida dono e
  tipo antes de gravar — evita CORS no bucket e um fluxo de "confirmar upload" em cada
  tela. Reavaliar se o tráfego no Render virar gargalo.

### Integração EnnyChat (recebimento + extensão) — 2026-11

- Spec: `HANDOFF_CLAUDE_CODE_ENNYCHAT.md` (raiz) e contrato `ENNYCHAT_CONTRATO.md`. Extensão Chrome MV3 em `Extensao-EnnyChat/` (projeto independente: `npm test`, `npm run build`, `npm run zip`).
- Fluxo: **Tratar** → extensão confere `data.status_operador` na lista de aceitos do site → `POST /api/integracoes/ennychat/faturas/sync` cria/acha o cliente (atribuído a `req.user.id`; `data.responsavel` ignorado). Ao salvar valor + anexar PDF → extensão relê o detalhe, baixa o PDF pela URL exata e envia a `.../faturas/:id/anexo`.
- Backend: `routes/ennychat.routes.js`, `lib/ennychat/*` (puro, testado em `ennychat.test.js`), `services/ennychatPdf.js` (texto do PDF → Worker de OCR; Pix pelo QR do extrator do servidor), `migration-30-ennychat.sql` (rodar no Supabase: `clientes.email/ennychat_fatura_id/contatos_alternativos/ennychat_status`, `ennychat_anexos`, `ennychat_config`).
- **Vínculo estrito** (`lib/ennychat/vinculo.js`): OS (mesma chave do site, `chaveOs`: depois da última `/`, só dígitos, sem zeros à esquerda; o prefixo antes da barra não conta — confirmado pelo dono em 2026-11-10) + nome (igualdade após normalizar caixa/acento) + vencimento (mesma data civil) + Pix válido (CRC). Qualquer falha ⇒ `pendente_revisao` com motivo; PDF pendente **não é guardado** (reabrir Tratar reprocessa). Idempotência por `(usuario, fatura, anexo_id)` e por SHA-256.
- Cliente existente: busca por `ennychat_fatura_id` → `os_numero` → telefone (variantes 9º dígito); ambíguo = revisão; só preenche campo vazio, divergência volta em `conflitos` (nunca sobrescreve).
- Não existem equipe/gestão no repo: `ennychat_config` é global e `PUT /config` aceita qualquer usuário autenticado (decisão do dono em 2026-11-10; para restringir, voltar `requireSupervisor`). **Lista de status aceitos vazia = nada entra.**
- **[VALIDAR]** relação `venda_os` × "Código" do PDF; significado de `status_pagamento/encerrado`; caminho completo de `/anexos`; host de download; catálogo de status. Ver `Extensao-EnnyChat/PENDENCIAS.md`.
- **Feito depois**: aba `/disparo/email` com tela de Status aceitos (ver seção abaixo); validação ao vivo no Chrome com clientes reais (OS, nome, vencimento e Pix). Testes de rota com Supabase falso não existem (só a lógica pura e a extração de PDF sintético foram exercitadas).
- Decisão: sem vínculo por aproximação (a planilha do supervisor usa regra mais frouxa — `casarPlanilhaPix.ts` — de propósito não reaproveitada).

### Deploy na Vercel — commits do Claude (2026-11)

- A Vercel (plano Hobby) só publica commits cujo **autor** é o Claude (`Claude <noreply@anthropic.com>`); commits com o autor do git local (`sdk.bettin@gmail.com`) ficam bloqueados e o site publicado não atualiza. Quem for commitar mudança do front deve usar `git -c user.name=Claude -c user.email=noreply@anthropic.com commit`. O backend (Render) não tem essa restrição.

### EnnyChat → sistema: dados completos, Pix na aba Extrator e upload original — 2026-11-11

- A extensão passa a trazer o que o site recebia "cru" (lista colada): **contrato** (= OS do EnnyChat, gravado em `numero_contrato` e `os_numero`), **tipo da fatura** (posição 1 = FPD, 2 = SPD), **prazo** (`prazo_data` → `data_prazo`, define a safra), valor, nome, telefone e e-mail. Busca do cliente existente: fatura EnnyChat → OS → contrato → telefone. Preenche só campos vazios (nunca sobrescreve); `importado_em` marcado.
- Boleto vinculado também grava **uma linha em `pix_extracoes`** (aparece na aba **Extrator de PIX** e alimenta a planilha do supervisor): arquivo `<cliente>.pdf`, código = "Código" do boleto, nome do PDF, vencimento, linha digitável quando lida. Idempotente por `pix_code`.
- **Upload original tem prioridade**: a extensão captura o PDF que o operador SOBE no EnnyChat (antes da compressão do EnnyChat) e envia com `origem=upload`; o backend sempre reavalia uma pendência quando chega o original. Ao abrir Tratar com PDF já salvo, baixa e envia como antes (`origem=download`).
- **Economia de requisições**: o `POST /faturas/sync` devolve `ultimo_anexo_id`, `pdf`, `pdf_motivo`, `pdf_atualizado_em`; a extensão só baixa/envia o PDF se aquele anexo ainda não foi vinculado (pendência recente não repete: 1 min para `extracao_falhou`, 10 min para o resto).
- **Extensão "Voxcel Assistente"**: endereços embutidos (`src/config.ts`), sem configuração. **Código de acesso** (hash no pacote, 5 erros = bloqueio de 15 min) ativa a extensão permanentemente naquele navegador; sem ativar não lê, não envia, não mostra nada. Bolinhas: verde some em segundos, preta = processando, âmbar/vermelha ficam mais tempo; "Fatura errada: <cliente>" continua como aviso maior. Imagens de capa em `Extensao-EnnyChat/store/`.
- E-mail: texto muda para cliente em atraso; painel "Resumo dos envios" (enviados, receberam, abriram, clicaram, devolvidos) alimentado pelos eventos opened/click do webhook (**migration-32**; marcar Opened e Click no webhook da Brevo).

### Disparo / E-mail (Brevo) — 2026-11

- Tela `/disparo/email` (`src/routes/disparo.email.tsx`, menu "Disparos") e backend `Backend-Trabalho/src/routes/disparoEmail.routes.js` (`/api/disparo-email/*`), worker `services/emailDispatch.js`, regras puras em `lib/email/*` (testadas), `migration-31-disparo-email.sql` (rodar no Supabase), webhook público `POST /api/webhooks/brevo`.
- **Envio só existe com a Brevo configurada no ambiente do Render**: `BREVO_API_KEY`, `BREVO_FROM_EMAIL`, `BREVO_FROM_NAME` (+ `BREVO_REPLY_TO`, `BREVO_WEBHOOK_TOKEN`, `BREVO_LIMITE_DIARIO`=300). Sem as 3 primeiras a aba mostra "envio ainda não disponível" e nenhum lote é criado. Webhook: cadastrar na Brevo `https://SEU-BACKEND/api/webhooks/brevo` com `Authorization: Bearer <BREVO_WEBHOOK_TOKEN>` (ou `?token=`), eventos: request, delivered, deferred, soft_bounce, hard_bounce, blocked, invalid_email, error, spam.
- **Elegível** (`lib/email/elegibilidade.js`): e-mail válido, valor, vencimento VÁLIDO (qualquer data: **cliente atrasado também recebe**; não há janela de vencimento nem exigência de status "verificado recentemente" — removido a pedido do dono em 2026-11-11), PDF vinculado pelo fluxo OS+nome+vencimento (`ennychat_anexos.vinculado` com o mesmo `pdf_path` do cliente), `ennychat_status` na lista de aceitos, sem envio aceito antes. Reenvio é intencional (botão na linha), contado à parte. Revalidado no servidor ao criar o lote e **antes de cada envio**. [VALIDAR] o texto do e-mail diz "com antecedência... antes do vencimento": para cliente atrasado vale revisar o modelo.
- Lote: máx. 300 faturas elegíveis dos resultados filtrados (aplicado no servidor), ordem determinística (vencimento, nome, id); cota diária da conta Brevo é global (soma de todos os operadores + reservas na fila) e a reserva é serializada por trava em memória (1 instância do Render); excedente NÃO é agendado para o dia seguinte. Nome da empresa fixado em `email_lotes.nome_empresa` na criação. Um e-mail por fatura (um `to`, um PDF `fatura.pdf`). `email_envios`: `tentativas` (técnicas) separado de `aceito_em` (aceitas para envio); índices únicos impedem duplicata (lote+cliente; um envio ativo por cliente). Resultado incerto (timeout) reconcilia com a Brevo antes de repetir; sem conseguir consultar, NÃO repete. Processo caiu: `processando` vira `falhou/interrompido` (não reenvia sozinho); `na_fila` retoma.
- Webhook: estado só avança (aceito < entregue < devolvido/falhou), evento antigo/duplicata ignorado.
- Decisões: mês de referência do e-mail = mês do vencimento (o `mes_referencia` do EnnyChat não é sincronizado); sem checagem "operadora = Claro" (todo cadastro do EnnyChat entra); config "Nome da empresa" e "Status aceitos" são globais (não há equipe); a revalidação do status NÃO usa a extensão em tempo real: vale o último status visto em Tratar.
- Testes: `lib/email/email.test.js` (puros) e `services/emailDisparo.test.js` (rotas + worker + webhook com provedor simulado e banco em memória `lib/email/supabaseFalso.js`; `lib/supabase.js` ganhou `__usarClienteDeTeste`). **Nenhum e-mail real foi enviado; envio real de teste só quando o dono pedir.** O banco em memória não é Postgres: validar em produção com a migration aplicada.
- Extensão: selo menor e que some sozinho; motivos `os/nome/vencimento_divergente` mostram "Fatura errada: <cliente>" (fica até clicar).

## Bugs corrigidos (histórico)

- **[2026-10] Importar lista só adiciona o que é novo (sem duplicar nem regravar)**: `POST
  /clientes/importar-lista` deixou de ser upsert por telefone. Carrega a carteira de cobrança do
  operador e pula quem já existe (mesmo telefone OU mesmo contrato, ver
  `lib/duplicadosImportacao.js`), sem sobrescrever valor/prazo do cliente existente; repetido no
  mesmo lote também é pulado. Nome sozinho NÃO conta como duplicata (homônimos e pessoa com 2
  números são casos reais). Efeito colateral: o 2º telefone de um cliente cujo contrato já existe é
  pulado (o índice único de contrato já impedia esse insert antes, só que com erro). Resposta ganhou
  `ja_existiam` e `ja_existiam_amostra`; a tela Importar mostra "N já estavam cadastrados".
  `POST /clientes` (cadastro manual) devolve 409 amigável se o telefone já existe. A importação da
  Ativação Chip continua como estava.
- **[2026-10] "APAGAR" do Painel de Exclusão deixava a carteira pela metade + filtros que não funcionavam**
  (relatado: depois de apagar tudo pelo supervisor ainda sobravam vários clientes só com o nome, Pix
  com mais de mil linhas sem como filtrar, e o filtro por data de importação não funcionava).
  Três causas: (1) `lib/exclusaoCriterios.js` lia com `.limit(50000)`, mas o PostgREST corta toda
  resposta em 1000 linhas (Max rows) e o `.limit()` não passa por cima -- cada "APAGAR" processava no
  máximo 1000 itens e dizia que tinha terminado; agora toda leitura pagina com `buscarTodos` e todo
  `.in()` grande é fatiado em lotes de 200. (2) Os critérios de PDF preservam o cliente de propósito,
  então sobravam clientes sem PDF e sem valor, e não existia critério pra eles -- novos critérios
  `clientes_sem_fatura` (só campanha cobrança; `sem_valor` padrão true) e `pix_extracoes` (todas /
  sem cliente / com erro / antes de uma data, via `lib/pixLimpeza.js`), ambos no resumo do painel.
  (3) Importar é upsert por telefone: reimportar quem já existia não muda `created_at`, então o filtro
  nunca achava o reimportado -- nova coluna `clientes.importado_em` (`migration-29`, atualizada a cada
  `POST /clientes/importar-lista`; se a migration não rodou, o upsert regrava sem a coluna) e o filtro
  da tela Clientes virou "Importado de/até" (usa `importado_em ?? created_at`). Tela Clientes ganhou
  também o filtro "Sobras: sem fatura e sem valor". Tela Extrator de PIX: lista agora carrega até 5000
  (antes cortava em 1000), filtros de situação / cliente / data e botão "Limpar lista"
  (`POST /pix/extracoes/limpar/preview` e `/limpar`, escopo do operador, exige "APAGAR").
- **[2026-10] Redesign, etapa final (telas restantes)**: marca em componente único
  (`components/shared/Marca.tsx`, usado na sidebar e no Login); `SectionCard` não mostra mais o
  "eyebrow" em linha própria (vira complemento discreto ao lado do título); Ativação Chip passou a
  se chamar "Clientes do chip" / "Conversas do chip" (igual ao menu) e o chat do chip usa a cor da
  marca; Perfil perdeu o status duplicado do WhatsApp (já está na sidebar); Conexão recolheu a lista
  estática "Proteções de envio". Qualidade, Importar, Tags e Safras já estavam enxutas e ficaram
  como estão (só herdam a nova identidade).

- **[2026-10] Redesign, etapas 7-8 (Histórico, Supervisor) + correção visual no Início**: Histórico
  — lotes em tabela (Lote, Status, Enviados com barra, Entregues, Lidos, Falhas, Criado em; clique
  abre o painel do lote como antes) e CSV/XLSX num menu "Exportar". Supervisor — abas agrupadas
  (Visão geral | Clientes, Faturas, Disparos | Planilha de PIX, Extrator pessoal | Exclusão
  separada à direita em vermelho), ícones corrigidos (Disparos usava chave), e na visão geral a
  tabela "Por operador" subiu para logo após os indicadores, com valor e gráfico lado a lado.
  Início — o cartão do WhatsApp (coluna lateral) usava uma grade de 2 colunas herdada do layout
  largo: o status "Desconectado" estourava a caixa; agora é uma lista rótulo/valor em largura total.

- **[2026-10] Redesign, etapas 4-6 (Conversas, Extrator de PIX, Início)**: Conversas — "Vincular
  cliente" só fica à vista (âmbar) quando não há vínculo; vincular/trocar e apagar foram para o
  menu ⋯; mensagens rápidas ganharam ícone de raio; verde do WhatsApp trocado pela cor da marca
  nos elementos de UI (as bolhas seguem iguais). Extrator de PIX — coluna única: Enviar, Extrações
  (largura total), depois Verificação + Planilha lado a lado; "Como funciona" recolhido. Início
  (ex-"Painel") — coluna principal (indicadores, disparos por dia, safras) + lateral (WhatsApp,
  desempenho, valor); "Atalhos" virou botões no cabeçalho (Novo disparo, Extrator de PIX). Só
  layout; nenhum dado/endpoint mudou.

- **[2026-10] Redesign, etapa 3 (Disparos) + faturas avulsas**: "Disparo" virou "Novo disparo", em duas
  colunas (Destinatários e Mensagem à esquerda; à direita, "Resumo do lote" com o botão
  "Revisar e disparar" fixo, WhatsApp, Configurações avançadas e Teste recolhidos). Sumiram os
  rótulos "Etapa N" (a numeração já estava errada). Lógica de criação do lote intacta. Em
  Clientes, "Faturas avulsas" é um botão no cabeçalho que abre um painel grande (sempre montado,
  só escondido) e há "Apagar todas" nas pendências: `DELETE /api/faturas/avulsas/pendentes`
  (só as do próprio operador, em lotes; lote que falha no Storage mantém a linha; grava auditoria).

- **[2026-10] Redesign, etapa 2 (Clientes)**: cabeçalho com "Novo cliente" + menu "Mais ações"
  (Importar pagos, Ler vencimentos dos PDFs, Refazer para todos); a verificação de vencimentos
  virou o hook `useVerificacaoVencimentos` (mesma API/polling, mostra o andamento no cabeçalho).
  Filtros PIX/fatura e disparos viraram seletores (mesmos estados e contagens). Tabela de 9 para
  7 colunas (Cliente = nome+telefone+safra; Fatura = valor+vencimento; Editar/Remover num menu ⋯).
  Upload de faturas avulsas foi para baixo da tabela. Lógica de dados não mudou.

- **[2026-10] Redesign, etapa 1 (identidade + menu)**: menu de 14 itens em 4 grupos virou
  5 blocos (Início/Conversas, Carteira, Disparos, Ferramentas, Ativação Chip); "Conexão" é o
  status do WhatsApp no rodapé da sidebar (clicável) e "Perfil" só no avatar. Rotas/URLs
  iguais. Sidebar verde-pinho (hue 170) em vez de grafite-azulado, cantos 6px, corpo em
  Hanken Grotesk (era Inter Tight), marca nova em SVG, item ativo com barra lateral. Plano:
  telas seguintes uma por vez (Clientes, Disparos, Conversas, Pix, Início).

- **[2026-10] Segurança rodada 2 (logs + criptografia)**: backend mascara dado
  de cliente em todo `console.*` (`lib/redigir.js`), sessão do WhatsApp vai cifrada
  (AES-256-GCM, env `DATA_ENCRYPTION_KEY` no Render; sem ela segue em texto puro) e
  o front não loga mais nome de arquivo (= nome do cliente) no console. Detalhes e
  pendências em `Backend-Trabalho/SEGURANCA.md`.

> Formato: **[data aproximada] título** — sintoma, causa raiz, arquivo(s) tocado(s).

- **[2026-10] Extrator de Pix: pesquisa na lista e 10 por página.** A lista
  "Extrações" (abaixo do extrator, `routes/pix.tsx`) ganhou campo de pesquisa
  (arquivo, cliente, chave Pix ou pedaço dela, valor, vencimento, status, erro;
  sem acento/maiúscula; vários termos = todos precisam bater; mostra "X de Y").
  A paginação passou de 50 para 10 por página e respeita o filtro.
- **[2026-10] Pix não extraído de faturas Claro "Print To PDF" (18 de 48).**
  Sintoma: PDFs de 4-6 páginas, 1ª página = capa "Você acabou de receber a sua
  primeira fatura" (sem Pix), fatura real na pág. 2, voltavam sem Pix. NÃO foi
  a auditoria (nenhum arquivo de extração mudou). Causa: "Microsoft Print To
  PDF" guarda cada página como UMA imagem de 144 dpi (1190x1682); o QR do Pix
  fica com ~1px por módulo. Pedir escala alta ao pdfjs (alvos 1800/2600)
  reamostra a imagem e o jsQR não lê (testado no Chromium: falha em todos os
  alvos, com e sem varredura em blocos; os PDFs Skia dos 200 anteriores
  passavam só no limite). Também: a capa gastava o timeout de 20s em
  varredura pesada antes de chegar na pág. 2. Correção em
  `pixExtractor.ts` e `pixExtractor.worker.ts` (espelhados): (1) `tentarCantoNativo`
  renderiza o canto em escala 2 (1px do canvas = 1px da imagem) e amplia 3x no
  canvas com suavização, lê direto (+ blocos só na janela justa); (2) duas
  passadas -- leitura nativa rápida em TODAS as páginas, depois a varredura
  completa de sempre. Validado no Chromium: 4/4 PDFs de "PDFS QUE DERAM ERRO"
  (repo-de-testes) + 95/95 de `novembro`, sem regressão.
- **[2026-10] Auditoria de segurança completa (backend, banco, storage/R2,
  WhatsApp, front, Worker, planilha).** Auth é Bearer (Supabase JWT no
  header), NÃO cookie: não existe CSRF, e o CORS fica com `credentials:false`
  de propósito. Corrigido:
  - **Path traversal no proxy de arquivos (crítico):** `/api/arquivos` olhava
    só o 1º segmento do path; `MEU_ID/../OUTRO/x.pdf` (ou `%2e%2e`, `\`)
    passava e o fallback do Supabase legado resolvia o `..` com a
    service_role. Agora `pathArmazenamentoValido()` em
    `Backend-Trabalho/src/lib/armazenamento.js` barra TODA operação (R2 e
    legado) antes de escolher o destino; também no `foto_path` do disparo
    (`envios.routes.js`) e no nome do documento recebido pelo WhatsApp
    (`services/chatIngest.js`, sanitizado só no path; `anexo_nome` mantém o
    original). Teste em `armazenamento.test.js`.
  - **XSS por arquivo vindo do WhatsApp:** o proxy repassava o Content-Type
    gravado e o front abria como `blob:` na origem do app (lê o token do
    localStorage). Agora lista branca (PDF, imagem raster, áudio, vídeo,
    texto) no proxy (`tipoExibivel`) E no front (`src/api.js`); o resto vira
    download binário. Proxy manda `nosniff` + CSP `sandbox`.
  - **Mídia recebida sem teto:** download do WhatsApp para a RAM sem limite
    (OOM derrubava todos). Teto `CHAT_MIDIA_MAX_MB` (padrão 25).
  - **Rate limit era um balde só:** sem `trust proxy`, `req.ip` era o IP do
    proxy do Render. Agora `app.set('trust proxy', 1)` + `ipKeyGenerator`
    (IPv6). JSON de 5 MB passou a ser lido DEPOIS do rate limit.
  - **server.js:** `helmet` (CSP fechada, HSTS, nosniff, sem X-Powered-By),
    `Cache-Control: no-store` em `/api`, erro 5xx não devolve mensagem
    interna, `requestTimeout` 15 min / `headersTimeout` 60 s (era 0 =
    slowloris), fail-fast em produção (sem `SUPABASE_URL`,
    `SUPABASE_SERVICE_ROLE_KEY` ou `FRONTEND_ORIGIN`, ou com `*` nela, o
    processo NÃO sobe e o Render mantém o deploy anterior).
  - **Status da planilha vazava dados:** `GET /integracao/planilha/status`
    devolvia linhas (nome/OS/vencimento de todos os operadores) a qualquer
    logado. Agora só quem iniciou e o supervisor veem o detalhe.
  - **Apps Script v4:** chave comparada em tempo constante; só grava valor
    que é Pix (`000201...`, até 512 caracteres) -- fórmula nunca entra.
  - **RLS "FOR ALL":** operador podia gravar direto pela API do Supabase
    (anon key + próprio JWT), pulando o backend. `migration-28` deixa as
    policies SÓ LEITURA, tira grants de escrita e as policies de upload
    direto no Storage da migration-5. **Precisa rodar no SQL Editor.**
  - ReDoS em `parseListaClientes` (regex quadrática), CSV injection com
    `+`/`-` (`exportar.js`), piso de 7 dias na retenção da limpeza, xlsx
    0.18.5 (CVE-2023-30533 / CVE-2024-22363) trocado pela 0.20.3 oficial nos
    dois repos, `npm audit fix` no backend (proxy-addr, qs, axios), logout
    limpa os Pix guardados no navegador, `robots.txt`/`X-Robots-Tag`
    bloqueiam indexação, `vercel.json` com cabeçalhos (frame-ancestors,
    nosniff, HSTS, Referrer-Policy, Permissions-Policy).
  - **Fica pro usuário (painel):** desligar cadastro público no Supabase
    Auth; tornar os repos privados (o histórico do Front ainda tem as
    planilhas de clientes do commit `87ef245`); Worker de OCR sem
    autenticação (código fora do repo); CSP completa do front ainda não
    aplicada (precisa teste no navegador por causa do Tesseract/jsDelivr).

- **[2026-10] "Atualizar Pix na planilha": 0 de 4013 linhas, todo vencimento
  1 dia antes.** Relatório: planilha lida como 09/10/2026, PDF 10/10/2026 (176
  "OS bate, vencimento não"). Upload manual funcionava. Causa: o Google entrega
  a data da célula como meia-noite no fuso da planilha; no App da Web esse
  fuso vem vazio e o script formatava no fuso do projeto Apps Script (EUA) --
  meia-noite em SP = 23h do dia anterior nos EUA. Fix (`PixPlanilha.gs` v3):
  `dataDaCelulaParaIso` = meia-noite + 12h lida em UTC (dia certo pra qualquer
  fuso entre -12h e +12h), sem `Utilities.formatDate`. Paridade com o upload
  manual refeita com as datas como o Google entrega: 1024 x 1024, 0 diferenças.

- **[2026-10] "Atualizar Pix na planilha": erro de fuso, "já em andamento" e
  sem progresso.** Relatado: 1ª tentativa não mudou nada, 2ª "já tinha uma em
  andamento", 3ª "Planilha recusou: Invalid argument: timeZone. Should be of
  type: String". Causa: no App da Web `getSpreadsheetTimeZone()` veio vazio
  (`Utilities.formatDate` exige texto); a 1ª chamada ainda rodava no servidor
  quando a 2ª chegou, e a tela não tinha como mostrar isso. Fix:
  - `PixPlanilha.gs` v2: fuso com fallback (`Session` → `America/Sao_Paulo`),
    planilha aberta por id (gravado no "Configurar chave"), protocolo por aba
    (`acao: "abas"` / `acao: "aba"`) e **releitura** das células depois de
    escrever (`verificadas`).
  - Backend: vira tarefa em segundo plano (`executarAtualizacao` em
    `lib/planilhaIntegracao.js`): busca Pix → lista abas → 1 chamada por aba
    (1 nova tentativa em erro passageiro; erro numa aba não para as outras).
    `POST /atualizar` devolve a tarefa já rodando em vez de 409;
    `GET /status` devolve o andamento.
  - Front (`BotaoAtualizarPlanilhaPix`): barra de progresso, aba atual, tempo,
    status por aba (gravados e conferidos / erro), resultado final.

- **[2026-10] Extração do Código: Worker primeiro, OCR local de fallback
  (corrige a entrada logo abaixo).** Relatado: "nenhum PDF achou o código,
  no F12 o worker não tá sendo usado". Testado com os 95 PDFs reais (Claro,
  nov/2026) do `erickda017/REPO-DE-TESTES`:
  - Os 95 são **imagem pura** (0 com camada de texto): a leitura de texto
    local nunca acha nada neles.
  - O Worker real achou o Código em **95/95** quando chamado. O problema era
    a versão anterior: leitura local PRIMEIRO + "pausa de 60s" do Worker
    após 3 falhas/timeouts seguidos. Em lote grande, 3 demoras do OCR.space
    desligavam o Worker e todos os PDFs seguintes ficavam sem Código.
  - Fix: `src/lib/camposBoleto.ts` (orquestrador, testável em Node). Worker
    SEMPRE primeiro (até 3 tentativas: espera 2s e 5s, em rede/429/5xx/
    timeout de 30s, pág. 1 e 2), **sem pausa**. Só se falhar ou não achar o
    Código: texto embutido (`textoCabecalhoPdf.ts`) → OCR local
    (`src/lib/ocrLocal.ts`, Tesseract.js, carregado sob demanda do
    jsDelivr, ~1,4MB de idioma). Campos do Worker têm prioridade.
  - OCR local: acha o rótulo "Código" no topo, RE-RENDERIZA só a caixa
    abaixo direto do PDF com a letra em ~45px, lê 3x só dígitos e "/" e
    exige 2 leituras idênticas. Vencimento: 3/3 leituras, ou 2/3 + a mesma
    data no OCR geral (2 de 3 leituras já deram "25/02/2026" num boleto de
    25/09/2026). Um PDF por vez; páginas 1–3 (pág. 1 às vezes é propaganda
    Globoplay).
  - Resultado nos 95, com Worker desligado à força: Código **95/95 certos,
    0 errados**; vencimento 92/95 certos, 0 errados (3 vazios). Com Worker
    respondendo 429: 20/20. Com o Worker real: 95/95, todos via Worker.
    ~4s por PDF no fallback (só quando o Worker falha).
  - Achado nos dados: `VERA MOREIRA DA SILVA.pdf` contém a fatura do
    WELBER SOUZA E SILVA (mesmo Código 577/129850901).
  - Self-check: `src/lib/camposBoleto.check.ts` (ordem/retentativas).

- **[2026-10] Worker de OCR parava depois de ~100 PDFs; casamento da planilha
  exigia nome.** O Worker `processo-de-pdf` (OCR.space grátis) falha em
  rajada (limite de taxa) e volta depois. Com ele fora, nenhum PDF ganhava
  "Código" e a planilha do supervisor não casava nada. Fix:
  - `src/lib/textoCabecalhoPdf.ts` (NOVO): lê a camada de texto do PDF
    (pdfjs `getTextContent`, sem OCR/rede), topo 25% → 50% → página
    inteira, páginas 1–3, até achar Código + Vencimento. Entende fatura em
    TABELA (rótulo numa linha, valor embaixo, associados pela posição x) e
    só aceita Código/Vencimento vindos de RÓTULO (nunca "a 1ª data").
    PDF escaneado (sem texto) → `semTexto`. Self-check:
    `textoCabecalhoPdf.check.ts`. Validado com PDFs gerados (tabela,
    propaganda na pág. 1, palavras soltas, escaneado), **não** com boletos
    reais das operadoras.
  - `pixWorkerClient.ts`: leitura local PRIMEIRO; Worker só se faltou
    Código ou Vencimento, e só completa campos vazios (texto do PDF é exato,
    OCR pode errar dígito). 1 nova tentativa em rede/429/5xx; 3 falhas
    seguidas → Worker pausado 60s (lote segue só com leitura local).
  - `casarPlanilhaPix.ts`: prioridade 1 = OS + vencimento + nome; prioridade
    2 = OS + vencimento (nome diferente/não lido), exceto se houver PDFs
    com mesma OS + vencimento e Pix diferentes (ambíguo). OS sozinha
    continua não bastando.

- **[2026-10] Planilha de PIX do supervisor: "289 já tinham PIX" com nada
  preenchido, e resumo sem explicação.** Na planilha real, a aba Agosto tem
  cabeçalho "COD PIX" mas a coluna guarda "PAGO 14-08" (é a OBS
  renomeada). O casamento confiava só no nome do cabeçalho, então essas
  289 linhas contavam como "já tem Pix" e nunca eram preenchidas. Fix
  (`src/lib/casarPlanilhaPix.ts`): só conta como Pix um texto começando com
  `000201` (BR Code). Se a coluna "de Pix" tem outro texto, ela não é
  sobrescrita e o Pix vai pra uma "COD PIX" nova na primeira coluna vazia
  à direita. Resumo agora tem `detalhes` (1 entrada por linha: aba, linha,
  OS, cliente, vencimento, status e motivo), `extracoesRecebidas` e
  `extracoesComOs`. A tela mostra as divergências (o que exatamente não
  bateu) e tem botão "Baixar relatório linha a linha (CSV)".

- **[2026-10] Planilha do supervisor voltava "-com-pix.xlsx" sem NENHUMA
  formatação.** Relatado com as planilhas reais ("com coluna pix PARA
  PAGAR.xlsx" e o resultado): cores de fundo, bordas e negrito sumiam de
  todas as abas (Setembro: 864 células com cor e 1519 com borda → zero). A
  cor da linha é o status do cliente, então parecia que os clientes tinham
  sido apagados. Os VALORES estavam todos lá: a comparação célula a célula
  achou 0 perdidas. A Julho "perder 88 linhas" eram linhas vazias só com
  formatação. Causa: `xlsx` (SheetJS community 0.18) não grava estilo, e o
  arquivo era reescrito inteiro com `XLSX.writeFile`. Fix:
  `Front-Trabalho/src/lib/xlsxPatch.ts` abre o .xlsx ORIGINAL (zip) e
  insere só as células de Pix/cabeçalho no XML da aba. Todo o resto
  (styles.xml, abas ocultas, filtros, fórmulas, larguras) fica intacto.
  `preencherPixNoWorkbook` agora devolve `escritas`. A coluna "COD PIX"
  criada herda o estilo da vizinha. CSV/.xls seguem pelo SheetJS (CSV não
  tem formatação). Testes: `src/lib/xlsxPatch.check.ts`.
  **Não usar `XLSX.writeFile` pra devolver planilha do usuário**.

- **[2026-10] Volume de log no Render.** Maior fonte: `messages.upsert` em
  `services/whatsapp.js` logava 1 linha por mensagem, inclusive lotes de
  sincronização. Outras: erros repetidos por evento/request (status de
  entrega, auth/perfil, URL assinada, webhook, falha por item de disparo,
  associação em import em massa) e loop de reconexão/pausa sem conexão.
  Fix: `Backend-Trabalho/src/lib/log.js` -- `logDev` (só fora de produção,
  ou com `LOG_VERBOSE=true`) e `logLimitado(chave, nivel, ...)` (1ª
  ocorrência sai, repetidas em 60s são contadas e saem como "+N
  suprimidas"). Nenhum erro foi removido, só agrupado. Erro por item de
  disparo continua completo em `envio_itens.erro`. Log novo usa ids, não
  nome do cliente.

- **[2026-10] Planilha do supervisor / casamento de PDF incompletos acima de
  1000 linhas.** `.limit(20000)` NÃO passa por cima do "Max rows" do
  PostgREST (1000 por padrão no Supabase) -- pede 20000 e recebe 1000, sem
  erro. `GET /supervisor/extracoes-pix` e `/supervisor/indice-pix` entregavam
  só os 1000 primeiros Pix (supervisor via linhas da planilha sem Pix mesmo
  já extraídos); `POST /faturas/avulsas` só casava contra os 1000 primeiros
  clientes; `associarPixPendenteAoCliente` só olhava 1000 pendências. Fix:
  `Backend-Trabalho/src/lib/buscarTodos.js` (pagina com `.range()` até
  esgotar). Os outros `.limit(20000)` (safras.js, supervisor dashboard)
  têm o mesmo problema latente e ainda não foram migrados.
- **[2026-10] Lote de 400+ PDFs barrado.** Extrator de Pix (`routes/pix.tsx`)
  tinha teto de UX de 100 arquivos/300MB -- removido (processamento já é em
  ondas de 3, sem pico de memória). `POST /faturas/avulsas`: teto por
  arquivo de 20MB → `FATURA_AVULSA_MAX_MB` (padrão 100; Supabase Storage
  free ainda recusa >50MB por objeto), aceita PDF sem mimetype pela
  extensão, e o front re-tenta falha de rede/rate limit (antes o arquivo
  se perdia no meio do lote).

- **[2026-09] Extração de PIX falhava (sem erro nenhum) em boletos cuja
  página é uma imagem rasterizada de baixa resolução -- não tem fix de
  scanner que resolva, só entrada manual.** Reportado: um boleto real
  (Claro/NET) tinha o Pix visível a olho nu mas a extração automática
  nunca achava. Investigado renderizando a página em várias resoluções/
  regiões e testando o algoritmo real (`pixExtractor.ts`, incluindo a
  varredura em blocos) contra o PDF -- a causa raiz NÃO é bug no código de
  scan: `pagina.getOperatorList()` mostrou que a página 2 desse PDF é UMA
  ÚNICA imagem embutida (`paintImageXObject`, ~1190x1682px cobrindo a
  página inteira -- a fatura inteira é uma "foto", sem texto/vetor real),
  e dentro dela o QR do Pix ocupa uns ~150x150px nativos -- menos de 3px
  por módulo pra um QR denso (payload Pix tem 140+ caracteres). Testado
  exaustivamente: renderizar em resolução mais alta (até 9000px de alvo),
  desligar suavização (`imageSmoothingEnabled=false`) e até binarização
  Otsu manual antes do jsQR -- nada recupera, porque a informação já não
  existe nos pixels de origem (é upscale do mesmo raster de baixa
  resolução, não tem detalhe novo pra "descobrir"). Improvável ser bug
  isolado desse boleto -- é decisão do gerador de fatura desse operador
  (rasterizar a página inteira), deve se repetir em outras faturas do
  mesmo template. Não dá pra "corrigir" a extração automática nesse caso
  (o dado realmente não é recuperável do PDF), então em vez disso:
  adicionado um jeito de colar a chave PIX manualmente na ficha do cliente
  (`ChavePix` em `src/routes/clientes.tsx`, reusa o `PATCH /clientes/:id/pix`
  que já existia pra "rodar verificação" -- não precisou de rota nova) e um
  aviso explicando o motivo quando um lote de extração termina com falhas
  (`src/routes/pix.tsx`), pra não parecer bug toda vez que isso se repetir.

- **[2026-09] "Chat" da Ativação Chip abria e mostrava a lista de clientes
  em vez do chat dedicado.** Causa raiz: `src/routes/ativacao-chip.tsx` e
  `src/routes/ativacao-chip.chat.tsx` compartilham o prefixo
  `ativacao-chip` no nome do arquivo, e no roteamento por arquivos do
  TanStack Router isso automaticamente torna `/ativacao-chip/chat` uma rota
  FILHA de `/ativacao-chip` (nesting implícito por convenção de nome, não
  precisa configurar nada explicitamente). `ativacao-chip.tsx`, porém,
  continha a página inteira da lista de clientes e nunca renderizava um
  `<Outlet/>` -- e sem `<Outlet/>` no componente pai, o Router nunca chega a
  montar o componente da rota filha, pra NENHUM caminho abaixo de
  `/ativacao-chip`. Resultado: clicar em "Chat" no menu sempre mostrava a
  mesma lista de clientes, porque o componente do chat dedicado
  (`ChatAtivacaoChip`) nunca era renderizado. Corrigido separando em dois
  arquivos: `ativacao-chip.tsx` virou um layout puro (só
  `component: () => <Outlet/>`), e a página da lista de clientes (conteúdo
  antigo) foi movida pra `ativacao-chip.index.tsx` (rota índice
  `/ativacao-chip/`) -- `ativacao-chip.chat.tsx` não mudou, só passou a
  renderizar de verdade agora que o pai tem `<Outlet/>`.

- **[2026-09] Painel de Exclusão podia deixar PDF órfão no Storage sem
  avisar (relatado: Storage size não caía depois de apagar).** Se a chamada
  ao Storage pra remover o arquivo falhasse por qualquer motivo (rede,
  permissão pontual), o código mesmo assim limpava `pdf_path` do cliente no
  banco logo em seguida -- perdendo a única referência que permitiria achar
  aquele arquivo de novo. O operador via "sucesso" (N clientes apagados) sem
  saber que o espaço não foi liberado de verdade. Corrigido em
  `backend/src/lib/exclusaoCriterios.js`: `removerDoStorageEmLotes` agora
  devolve quais caminhos falharam, e `apagarPdfsDeClientes` só limpa
  `pdf_path` de quem teve o arquivo CONFIRMADAMENTE removido -- cliente com
  falha continua com o ponteiro intacto (reaparece no próximo preview/
  execução em vez de virar órfão irrastreável). Os outros dois critérios
  (`clientes_por_tag`, `historico_mensagens`) continuam apagando a
  linha/conversa mesmo com falha isolada no Storage (é o propósito deles),
  mas agora logam alto quando isso acontece.

- **[2026-09] (continuação do bug acima) Fix anterior não bastou -- Storage
  falhava SEM devolver erro nenhum.** Depois do fix acima, o usuário ainda
  relatou que TODOS os PDFs continuavam no bucket após usar o painel.
  Causa raiz mais funda: `removerDoStorageEmLotes` só considerava falha
  quando a API do Supabase devolvia `error` preenchido -- só que a API pode
  devolver `error: null` e mesmo assim não remover nada (não erra pra
  "arquivo não encontrado" nem pra alguns cenários de permissão, só
  devolve em `data` a lista do que FOI removido de verdade). Corrigido:
  agora compara o tamanho de `data` com o do lote pedido -- qualquer
  diferença, mesmo sem erro, conta como falha (loga um "ATENÇÃO" nos logs
  do Render). Também adicionado
  `GET /api/supervisor/exclusao/diagnostico-storage` (botão "Rodar
  diagnóstico" na própria aba Exclusão) -- sobe + tenta apagar um arquivo
  de teste descartável (nunca toca em fatura real) e mostra o resultado
  cru de cada etapa, pra isolar upload vs. remoção vs. bucket errado sem
  precisar de acesso externo ao Supabase.

- **[2026-09] Converter lista crua descartava cliente inteiro quando cada
  campo vinha em linha separada por linha em branco.** Listas coladas direto
  de PDF/relatório (ex.: nome, linha em branco, número de contrato, linha em
  branco, "CPF ...", linha em branco, telefone(s)) faziam o parser fechar o
  bloco do cliente em CADA linha em branco (`ehSeparador` tratava `''` igual
  a `#####`), então o nome era finalizado sem telefone (virava aviso "nenhum
  telefone encontrado" e sumia) e os campos seguintes (contrato/telefone/
  fatura/valor) viravam "trecho não reconhecido" por não ter bloco aberto —
  o cliente inteiro era perdido na conversão, mesmo com fatura/valor
  presentes. Corrigido em `backend/src/lib/parseListaClientes.js`: só o
  separador explícito `#####` fecha o bloco atual agora; linha em branco
  pura é ignorada (um NOME novo já fecha o bloco anterior sozinho, então não
  dependia da linha em branco pra separar clientes diferentes).

- **[2026-09] Converter lista crua perdia valor/Fatura N/prazo de TODOS os
  clientes quando a lista tinha o nome do plano/operadora (ex.: "CLARO
  MEGA") entre os telefones e a linha "Fatura N".** Esse texto tem letra e
  não bate com nenhum campo reconhecido (CPF/Fatura/valor/data/dígitos), então
  o parser tratava como o NOME do PRÓXIMO cliente — fechando o bloco do
  cliente real ANTES da linha "Fatura N"/valor/prazo (que ficavam `null`) e
  abrindo um bloco fantasma ("CLARO MEGA") sem telefone, descartado com
  aviso "nenhum telefone encontrado". Os telefones/contrato continuavam
  sendo importados, mas sem valor/tipo_fatura/data_prazo nenhum — silencioso,
  só percebido comparando com a lista original. Corrigido em
  `backend/src/lib/parseListaClientes.js` com lookahead: um trecho com letra
  só abre bloco novo se o PRÓXIMO campo reconhecido não for Fatura/valor/
  prazo (cliente de verdade sempre tem contrato/CPF/telefone antes desses
  campos); parser reescrito pra operar sobre um stream de tokens (em vez de
  linha por linha) pra viabilizar esse lookahead através de quebras de linha.

- **[2026-08] Dashboard do Supervisor contava clientes com números vinculados
  em dobro.** `GET /api/supervisor/dashboard` (`backend/src/routes/
  supervisor.routes.js`) contava toda linha da tabela `clientes` sem filtrar
  `cliente_principal_id` — um cliente com 2+ números vinculados
  (migration-15, PDF/Pix/valor propagados pra todas as linhas do grupo via
  `faturaPropagacao.js`) virava 2+ "clientes" nos cards "Clientes", "Com PDF"
  e "Com PIX", tanto por operador (`por_operador[]`) quanto no total geral
  (`totais`). A mesma regra já valia em `GET /api/supervisor/operadores`
  (só a linha principal conta) e no dashboard do próprio operador
  (`dashboard.routes.js`) — só o Dashboard do Supervisor tinha ficado pra
  trás. Corrigido com um helper único (`somenteLinhasPrincipais()`) aplicado
  em toda contagem de clientes da rota.

- **[2026-08] `render.yaml` sobrescrevia o `DAILY_LIMIT` do código.** Ao subir o
  limite diário pra 300 direto no default de `dispatchQueue.js`, o
  `backend/render.yaml` ainda tinha `DAILY_LIMIT: value: 100` hardcoded como env
  var do serviço no Render — que tem prioridade sobre o default do código. O
  limite mudado só valeria em ambiente local sem essa env var setada; em
  produção continuaria em 100. Corrigido sincronizando os dois (e aproveitado
  pra já adicionar as novas env vars de PIX/retenção de faturas no mesmo
  arquivo, pro deploy não ficar dependendo só dos defaults do código).
- **[2026-08] Filtro "Entregues"/"Lidos" no Histórico sempre devolvia lista
  vazia.** `GET /envios/:id/itens?filtro=entregue` filtrava
  `.eq('status', filtro)`, mas `status_entrega` (não `status`) é a coluna que
  guarda `entregue`/`lido` — a coluna `status` só tem
  `pendente|enviado|erro|numero_invalido|cancelado`. Bug pré-existente,
  encontrado ao revisar o mesmo arquivo por causa de outra mudança. Corrigido
  em `backend/src/routes/envios.routes.js` mapeando esses dois filtros pra
  `status_entrega`.
- **[2026-08] Itens de um disparo cancelado ficavam "pendente" pra sempre.**
  Ao implementar cancelar disparo, a primeira versão só mudava
  `envios.status` pra `cancelado` e não tocava nos `envio_itens` ainda
  pendentes — eles continuavam contando como "pendente" no dashboard e nos
  filtros do Histórico mesmo depois do lote ser interrompido de vez (nunca
  mais seriam enviados). Corrigido: cancelar agora também marca esses itens
  como `cancelado` (novo valor de `envio_itens.status`,
  `marcarItensPendentesComoCancelados` em `dispatchQueue.js`).
- **[2026-08] Backend não subia de jeito nenhum — `useMultiFileAuthState is not a
  function`.** Causa: `whatsapp.js` importava o pacote Baileys como
  `import baileysPkg from '@whiskeysockets/baileys'` e depois desestruturava
  `baileysPkg.default`, `baileysPkg.useMultiFileAuthState` etc — mas a versão instalada
  do pacote (`6.7.24`) exporta `makeWASocket` **diretamente** como default export (uma
  função), não como um objeto com essas propriedades dentro. `baileysPkg` era na
  verdade a própria função `makeWASocket`, então `baileysPkg.useMultiFileAuthState`
  era `undefined`. **Esse era o bug mais crítico do projeto: o sistema inteiro não
  funcionava, o servidor crashava logo na inicialização.** Corrigido trocando pra
  `import makeWASocket, { useMultiFileAuthState, DisconnectReason } from
  '@whiskeysockets/baileys'` (named imports direto). Arquivo:
  `backend/src/services/whatsapp.js`.
- **[2026-08] Números com DDD 55 (região de Santa Maria/RS) ficavam com JID errado.**
  Causa: `formatJid`/`validarNumero` decidiam se o número "já tinha código do país"
  checando `numero.startsWith('55')` — mas DDD 55 existe de verdade no Brasil, então um
  número local tipo `55991234567` (DDD 55 + celular) era confundido com um número já
  internacionalizado, e ficava faltando o `55` de código do país de verdade
  (resultado: JID teria só 11 dígitos em vez de 13, mensagem não seria entregue).
  Corrigido: decisão agora é por **tamanho** (≤11 dígitos = sem código do país, precisa
  prefixar `55`), não por prefixo. Extraído pra um helper compartilhado
  `backend/src/lib/telefone.js` (`normalizarTelefone`, `formatJid`).
- **[2026-08] Telefone salvo sem normalização — upsert por telefone podia duplicar
  cliente.** Causa: `clientes.routes.js` e `importLote.js` salvavam o telefone
  exatamente como veio do formulário/planilha (`"(11) 99999-9999"`,
  `"11 99999-9999"`, `"11999999999"` etc.), mas o unique index do banco
  (`clientes_telefone_key`) é comparação exata de string — reimportar a mesma pessoa
  com formatação levemente diferente criava um cliente duplicado em vez de atualizar.
  Corrigido: telefone é normalizado (`normalizarTelefone`, mesmo helper acima) antes de
  qualquer insert/update/upsert. **Atenção**: isso não migra automaticamente clientes já
  cadastrados antes dessa correção — script de migração (com checagem de colisão) está
  comentado no fim de `backend/supabase-schema.sql`.
- **[2026-08] Limite diário de disparo resetava 3h mais cedo que a meia-noite real (em
  Brasília).** Causa: `contarEnviadosHoje`/`proximaJanela` calculavam "início do dia"
  com `new Date(); setHours(0,0,0,0)`, que usa o fuso do **servidor** — no Render isso é
  UTC, então "meia-noite" pro código era 21h em Brasília. Corrigido: início do dia
  agora é calculado explicitamente no fuso `America/Sao_Paulo` (Brasil não tem mais
  horário de verão desde 2019, offset fixo `-03:00`), independente do fuso do servidor.
  Arquivo: `backend/src/services/dispatchQueue.js`.
- **[2026-08] PDF de cliente removido ficava órfão no Storage.** `DELETE
  /api/clientes/:id` apagava só a linha do banco, nunca o arquivo no bucket `faturas`
  — acumulava lixo pra sempre. Corrigido: agora busca `pdf_path` antes de deletar e
  remove do Storage também (best-effort — se falhar, só loga, não derruba a resposta
  já que o cliente já foi removido do banco, que é o que importa pro usuário).
- **[2026-08] Uploads sem validação de tipo/tamanho.** `POST /api/clientes/:id/pdf`
  aceitava qualquer arquivo (sem checar mimetype) e sem limite de tamanho (multer
  default = ilimitado). Mesma lacuna em `POST /api/importacao` pros campos `planilha`
  e `zip`. Corrigido: `fileFilter` validando mimetype esperado + `limits.fileSize`
  (20MB pra PDF de cliente, 200MB já existia pro zip/planilha da importação em massa).
  Junto com isso, adicionado um error handler global no Express (`server.js`) — sem
  ele, um erro do multer (ex: tipo de arquivo rejeitado) caía no handler padrão do
  Express e devolvia uma página HTML de erro em vez de JSON, quebrando o
  `res.json().catch()` do `frontend/src/api.js`.
- **[2026-09] Responder um contato de "@lid" pelo WhatsApp OFICIAL no celular (fora
  da plataforma) criava um contato NOVO "Contato não identificado" duplicado.**
  Causa: quando o WhatsApp esconde o número real de um contato atrás de um `@lid`
  (identificador opaco, cada vez mais comum), o Baileys só manda os campos que
  permitem resolver o telefone real (`remoteJidAlt`/`senderPn`) em certas mensagens —
  normalmente resolve na primeira mensagem que o cliente manda pra gente, mas o eco de
  uma resposta enviada pelo WhatsApp oficial no celular (sincronização multi-device,
  fora da plataforma) chega sem esses campos e sem cache do Baileys, então cada
  resposta assim criava uma conversa-fantasma nova. Corrigido: a conversa já resolvida
  guarda o `@lid` numa coluna própria (`conversas.lid`, ver
  `migration-24-lid-persistente.sql`) na primeira vez que resolve com sucesso; da
  próxima vez que esse mesmo lid aparecer sem dar pra resolver pelos campos do
  Baileys, o código consulta essa coluna antes de desistir e reaproveita a conversa já
  existente. Arquivo: `backend/src/services/chatIngest.js`
  (`resolverTelefonePorLid`).
- **[2026-09] Contador de "não lidas" do chat podia inflar em reentrega de
  mensagem.** `upsertConversa` incrementava `nao_lidas` (e trocava "última mensagem")
  toda vez que uma mensagem era PROCESSADA, mesmo quando ela já tinha sido gravada
  antes (o `mensagens.upsert` com `ignoreDuplicates` evita duplicar a LINHA da
  mensagem, mas o contador já tinha subido antes dessa checagem) — um replay do mesmo
  evento pelo WhatsApp (reconexão, sincronização de histórico) inflava o badge de não
  lidas de mensagens que o operador já tinha lido. Corrigido: a atualização de
  resumo/contador (`atualizarResumoConversa`) só roda depois de confirmar que o
  `upsert` da mensagem devolveu uma linha nova (mensagem realmente inédita), não mais
  incondicionalmente. Arquivo: `backend/src/services/chatIngest.js`.
- **[2026-09] `GET /chat/conversas` sem paginação — mesmo padrão do bug já corrigido
  em `GET /clientes`.** Sem `.range()`, o PostgREST cortava em 1000 conversas por
  padrão sem avisar; uma carteira de chat com mais uso (meses de conversas) perderia
  as mais antigas da lista em silêncio. Corrigido: rota agora devolve
  `{ itens, total }` paginado (mesmo `lerPaginacao` das outras rotas); o front pagina
  por baixo dos panos até coletar tudo (`frontend/src/lib/conversasPaginadas.ts`,
  mesmo padrão de `clientesPaginados.ts`).

## Deploy

- **Backend**: Render, Web Service configurado manualmente pelo painel (não
  via Blueprint/`render.yaml` — se existir um `render.yaml` no repo, é só
  referência/histórico, não é a fonte de verdade do deploy real; ver
  `backend/CLAUDE.md`). Sessão do WhatsApp persistida no Supabase (tabela
  `whatsapp_sessions`), não precisa de Persistent Disk.
- **Frontend**: 100% estático, hospedável em qualquer CDN. Suporte oficial a:
  - **Render Static Site** (via `render.yaml`, já configurado).
  - **Vercel** (`[2026-08]`) — `frontend/vercel.json` (build command, output
    directory `dist`, rewrite de SPA pra `index.html`, cache imutável pros assets com
    hash). Passo a passo completo (incluindo o detalhe de setar "Root Directory" =
    `frontend` no dashboard do Vercel, já que o repo é monorepo com `backend/` junto)
    em `frontend/README.md`. Depois do deploy, é preciso atualizar `FRONTEND_ORIGIN`
    no backend com a URL gerada pelo Vercel, senão o CORS bloqueia.
  - Netlify/Cloudflare Pages funcionam do mesmo jeito (build `npm run build`, output
    `dist/`) mas não têm um arquivo de config dedicado no repo ainda — se alguém pedir
    isso, seguir o mesmo padrão do `vercel.json` (equivalente seria `netlify.toml` ou
    config direto no dashboard do Cloudflare Pages).

## Decisões e não-decisões

- **Não migrado multer 1.x → 2.x apesar do aviso de segurança do `npm install`.** O
  advisory é sobre DoS em parsing de multipart, não RCE/leak — risco aceitável pra uso
  pessoal com poucos usuários confiáveis. Migrar exigiria revisar toda a API de
  `multer.fields()`/`multer.single()` usada nas rotas, o que é mudança maior demais
  pra fazer sem testes de regressão completos. **Se for revisitar, ver `backend/src/
  routes/clientes.routes.js` e `importacao.routes.js`.**
- **JID assume sempre Brasil (código de país 55).** `normalizarTelefone` não suporta
  números internacionais — decisão consciente porque o sistema é de uso pessoal/local.
  Se algum dia precisar de clientes fora do Brasil, essa função precisa aceitar o
  código do país como parâmetro em vez de assumir `55`.
- **RLS**: a `migration-13-multi-tenant.sql` (2026-08) já adicionou policies reais de
  isolamento por `usuario_id` nas tabelas principais (`clientes`, `envios`, `envio_itens`,
  `conversas`, `mensagens`, `tags`, `cliente_tags`, `respostas_rapidas`, `pix_extracoes`,
  e depois `faturas_pendentes`/`safras_historico`). Só `whatsapp_sessions`,
  `auditoria_exclusoes`, `perfis` e `tratativas` continuam com RLS habilitado **sem**
  policy — intencional, não bug: o backend usa a `service_role key` (ignora RLS de
  qualquer forma), e a ausência de policy nessas tabelas específicas faz uma tentativa
  de acesso direto via `anon key` (bypassando o backend) retornar zero linhas — postura
  mais segura por padrão. Vale lembrar: um vazamento da `service_role key` ainda expõe
  tudo mesmo com as policies das tabelas principais (ela sempre ignora RLS) — elas
  protegem contra outro cenário (JWT de usuário comum vazado, ou bug de rota que
  esqueça o filtro `usuario_id`), não contra isso.
- **WhatsApp normal (Baileys/QR Code), não a API oficial da Meta.** Decisão original do
  projeto — mais barato e sem burocracia de aprovação de template, mas com risco real
  de bloqueio de número (ver `README.md`, seção "Avisos importantes"). O código já foi
  desenhado pra troca ser isolada (`backend/src/services/whatsapp.js` mantendo a mesma
  interface pública) caso migre pra Cloud API no futuro — não reescrever o resto do
  sistema quando isso acontecer.

## Riscos conhecidos (não são bugs de código, são do modelo do produto)

- Automatizar o WhatsApp normal viola os Termos de Uso da Meta — risco de bloqueio do
  número existe mesmo com delay/pausa/limite diário, cresce com volume e com mensagens
  muito idênticas/genéricas.
- Free tier do Render "dorme" o serviço — ao acordar, a conexão do WhatsApp precisa
  reconectar (a sessão salva evita reescanear QR, mas leva alguns segundos).

## [2026-08] Rodada de features: extração no servidor, clientes pagos, dashboard, disparos por cliente, perfil no header, upload avulso

Seis mudanças pedidas numa tacada só. Documentando juntas porque se apoiam nas mesmas
libs novas.

- **Libs novas compartilhadas no backend** (`backend/src/lib/`): `pixValidacao.js`
  (CRC16 do payload Pix, espelha `pixExtractor.ts`), `nomeMatch.js` (espelha
  `clienteMatch.ts` do frontend, pro backend também poder casar nome de cliente sem
  depender do navegador), `pixPersistencia.js` (resolver cliente + gravar
  `pix_extracoes` + propagar pro cliente — usada por `boletos.routes.js` e pela nova
  extração no servidor), `tagsEfeito.js` (cancelamento de itens pendentes ao aplicar
  tag `permite_disparo:false`, extraída de `tags.routes.js`), `faturasPendentes.js`
  (fila de PDFs avulsos sem cliente correspondente ainda).

- **Extração de Pix no servidor ("opção 2")** — `backend/src/services/
  extratorServidorPix.js` + `POST /api/pix/extracoes/extrair-servidor`. A extração
  PADRÃO continua 100% no navegador (ver decisão de 2026-08 mais acima nesse mesmo
  arquivo sobre por que o servidor não deve tocar em bytes de PDF). Esta é uma
  alternativa explícita, escolhida pelo operador na tela `/pix`, pra quando o
  navegador não dá conta. **O que evita repetir o erro de RAM de antes:** processa
  UM PDF por requisição (nunca um lote inteiro), usa `diskStorage` (nunca guarda o
  PDF inteiro num Buffer da aplicação), tem uma fila em memória
  (`executarSequencial`) que serializa as extrações mesmo se chegarem requisições
  concorrentes, e faz cleanup explícito de canvas/página/documento entre um PDF e o
  próximo (mais `global.gc()` opcional se o processo subir com `--expose-gc` — ver
  `render.yaml`/`package.json`, `npm start` agora usa essa flag). Usa `pdfjs-dist`
  (build legacy, sem DOM) + `@napi-rs/canvas` (binário pré-compilado, não precisa de
  libs nativas do sistema) + `jsqr` — três dependências novas, **rodar `npm install`
  antes do deploy**. Este endpoint só extrai o Pix (texto) — não sobe o PDF em si pro
  Storage (isso é papel do upload de faturas avulsas ou do modo navegador).
  Limite `PIX_SERVIDOR_MAX_ARQUIVO_MB` (padrão 12MB, só por arquivo já que é 1 por
  vez).

- **Importar clientes PAGOS** — `POST /api/clientes/importar-pagos` (tela Clientes,
  botão "Importar pagos"). Cola uma lista de nomes (1 por linha), casa cada um contra
  os clientes já cadastrados (mesmo critério de nome usado no resto do sistema) e
  aplica a tag "Pago" (criada automaticamente na primeira vez, já como
  `permite_disparo:false` — então quem leva essa tag sai dos disparos pendentes e
  futuros, efeito reaproveitado de `lib/tagsEfeito.js`). Devolve quem foi encontrado
  e quem não bateu com ninguém, pra revisão manual.

- **Dashboard: valores e dados dinâmicos** — `GET /api/dashboard/resumo` ganhou
  `valor_medio`, `valor_total`, `faturas_com_valor` (média/soma de `clientes.valor`
  não nulo) e `serie_disparos_7dias` (contagem diária de `envio_itens` enviados, fuso
  de SP). Front (`routes/index.tsx`) ganhou 3 cards novos + um `BarChart` (recharts,
  já era dependência do projeto) dos disparos por dia.

- **Disparos recebidos por cliente** — `GET /api/clientes` agora devolve
  `disparos_recebidos` (contagem de `envio_itens` com `status='enviado'`, histórico
  completo, calculada só pra página atual) em cada cliente, e aceita
  `?recebeu_disparo=true|false` como filtro (resolvido via subquery antes da query
  principal, mesmo padrão já usado pro filtro por tag). O front (`clientes.tsx`)
  filtra client-side sobre esse campo (mesma filosofia do resto da tela, que já
  carrega a lista inteira via `useAppState` e filtra em memória) e mostra uma coluna
  "Disparos" na tabela.

- **Perfil no canto superior direito, sem e-mail** — o bloco de perfil (avatar + nome
  + e-mail + sair) saiu do rodapé da sidebar (`AppShell.tsx`) e virou um
  `DropdownMenu` no header, ao lado do `ThemeToggle`. Só mostra nome + avatar — o
  e-mail não aparece mais por padrão em lugar nenhum do shell (só em Configurações,
  se o operador for lá editar o perfil). A sidebar manteve o indicador de status do
  WhatsApp no rodapé, só perdeu o bloco de perfil/logout.

- **Upload de faturas avulsas, sem planilha** — `POST /api/faturas/avulsas` (tela
  Faturas, nova seção no topo). Sobe 1 PDF por vez (front chama uma vez por arquivo),
  tenta casar pelo nome do arquivo com um cliente já cadastrado — achando, associa na
  hora (mesmo efeito de `POST /clientes/:id/pdf`); não achando, o PDF fica guardado
  no Storage sob `pendentes/<usuario_id>/...` e uma linha em `faturas_pendentes`
  (`migration-18-faturas-pendentes.sql`) registra a pendência. **A parte que fecha o
  ciclo:** `associarPendentesAoCliente` (lib/faturasPendentes.js) é chamada logo após
  qualquer criação de cliente (`POST /clientes` e `POST /clientes/importar-lista`) —
  se o nome bater com alguma pendência, o PDF é movido pra pasta do cliente e
  associado automaticamente, sem o operador precisar voltar e re-subir nada. **Não
  fiz o mesmo wiring em `services/importLote.js`** (upsert da importação em
  massa/zip): esse arquivo já tem uma lógica própria de "sem PDF correspondente = não
  cria o cliente" que teria que ser repensada pra caber a checagem de pendências sem
  risco de regressão — deixei de fora por segurança, não por esquecimento. Se algum
  dia isso for pedido, é o lugar certo pra olhar. A tela de Faturas também lista as
  pendências com um botão de vínculo manual (`POST /faturas/avulsas/pendentes/:id/
  associar`) e de descarte.

- **[2026-09] Mesmo fechamento de ciclo pro Pix** — pedido do usuário: "Importei Pix,
  e depois os clientes. Mas o sistema não tá associando um ao outro sozinho. Ele DEVE
  associar assim que identificar que tem Pix sem cliente associado". O gap: quando o
  Pix é extraído (`POST /pix/extrair-servidor` ou `POST /boletos/salvar-pix`) antes do
  cliente existir, `resolverClientePix` (lib/pixPersistencia.js) não acha ninguém pelo
  nome do arquivo e a extração fica salva em `pix_extracoes` com `cliente_id` nulo —
  e nada nunca voltava pra tentar de novo. Agora existe `associarPixPendenteAoCliente`
  (lib/pixPersistencia.js), espelhando exatamente `associarPendentesAoCliente` acima:
  chamada logo após criar um cliente (`POST /clientes` e `POST
  /clientes/importar-lista`), busca entre as extrações do usuário com `cliente_id`
  nulo alguma cujo nome de arquivo bata (mesmo critério de sempre — exato, senão
  "contém", mínimo 3 caracteres) e, achando, propaga pix/valor/vencimento/linha
  digitável pro cliente e grava o `cliente_id` na extração. Só a primeira que bater;
  havendo mais de uma pendente pro mesmo nome, as demais continuam sem cliente pra
  vínculo manual na tela de Pix. Mesma decisão de escopo de cima: **não** foi ligado
  em `services/importLote.js` (import em lote com planilha+PDF) — nesse fluxo o Pix
  de cada linha já vem casado inline no próprio upsert (extraído no navegador antes de
  chegar aqui), não depende de `pix_extracoes` pendente.

### Rate limit bloqueava importação legítima de muitos clientes — 2026-09

- Relatado: "Tô tentando importar um bocado de clientes mas dá esse erro antes
  de funcionar 'Muitas requisições em pouco tempo nesta operação...'". Causa:
  `limiteSensivel` (`backend/src/lib/rateLimit.js`, criado pro item "Rate
  limiting na API" acima) tem um teto de 30 requisições/5min, pensado pra
  ações OCASIONAIS e pesadas (disparar um lote, mensagem de teste, exclusão em
  massa). Só que três rotas usavam esse MESMO limitador sendo chamadas 1 VEZ
  POR ARQUIVO dentro de um fluxo em lote, não 1 ação isolada:
  `POST /importacao/upload-pdf` (tela Importar, planilha+zip -- ver
  `frontend/src/lib/importacaoBrowser.ts`), `POST /clientes/:id/pdf` (tela
  Pix, extração "opção 1" no navegador -- ver `routes/pix.tsx`, `extrair()`) e
  `POST /pix/extrair-servidor` (mesma tela, "opção 2" no servidor). Os três
  processam em lotes de 10 (3 em paralelo) — uma importação de mais de ~30-40
  PDFs batia no teto de 30/5min bem no meio do processo, sem o operador ter
  feito nada de errado (só importar um volume normal de clientes). Corrigido
  com um segundo limitador, `limiteImportacaoArquivo` (mesmo arquivo), 1000
  requisições/10min — generoso o bastante pra qualquer importação realista,
  ainda finito (não remove a proteção contra abuso, só ajusta o teto pro
  volume real desse tipo de operação). `limiteSensivel` continua igual pras
  rotas de ação única (disparar lote, teste, importar-lista/importar-pagos/
  identificar-lista — que recebem a lista inteira numa chamada só, não 1 por
  arquivo).
- **[2026-09] Segundo bug, exposto pelo primeiro fix**: destravado o rate
  limit, apareceu "campo 'caminho' é obrigatório e não pode conter '..' ou
  caracteres inválidos" pra PDFs com nome real (ex.: "...-LUCIANA DE JESUS
  RIBEIRO BORGES.pdf") — provavelmente já existia antes, só nunca dava tempo
  de aparecer (o rate limit cortava a importação antes de chegar num nome
  "problemático"). Causa: `CAMINHO_VALIDO` (`backend/src/routes/importacao.routes.js`,
  regra anti path-traversal de `POST /upload-pdf`) só aceita
  `[a-zA-Z0-9_-./]` — sem espaço. O `caminho` que o front monta é
  `${telefone}/${timestamp}-${nomeOriginalDoPdf}`, e nome de cliente de
  verdade quase sempre tem espaço (às vezes acento, parênteses, apóstrofo).
  O resto do sistema resolve isso SANITIZANDO o nome (ver
  `lib/nomeArquivoSeguro.js`, usada em `clientes.routes.js`/
  `faturasPendentes.routes.js`/`chat.routes.js`) em vez de rejeitar a
  requisição inteira -- só esta rota ficou de fora desse padrão. Corrigido
  no FRONT, não no back: nova `nomeArquivoParaCaminho()` (mesmo critério de
  `nomeArquivoSeguro`) sanitiza só a parte do nome que vira `caminho`, antes
  do upload (`importacaoBrowser.ts`). Não dava pra sanitizar só no backend
  (mais "correto" à primeira vista) porque o front usa o `caminho` LOCAL
  (não o `path` que o backend devolve) como `pdf_path` do cliente lá na
  frente — sanitizar só do lado do backend deixaria o arquivo salvo sob uma
  chave e o `pdf_path` gravado no cliente apontando pra outra, quebrado.
  **[2026-09] `importacaoBrowser.ts` foi removido logo depois** (ver seção
  "PDF sem planilha obrigatória" abaixo) -- este bug ficou resolvido só por
  um tempo curto antes do fluxo inteiro sumir.

### PDF sem planilha obrigatória — importação em dois passos independentes — 2026-09

- Pedido direto do operador, depois de bater 2x seguidas no mesmo sintoma (rate
  limit, depois nome de arquivo com espaço) tentando usar a tela Importar:
  "DELETA essa opção maldita de ser obrigatório subir um zip com planilha de
  cliente. Deixa uma opção no lugar de subir SO OS PDFS pro banco, e eles
  ficam em estado de aguardando cliente se não tiver cliente, mas a partir do
  momento que um cliente for identificado ele será associado
  automaticamente. O worker tá IMPEDINDO o casamento dos PDFS com clientes
  por causa do limite de 1mb. O PDF não precisa mais passar pelo worker, as
  informações já são tiradas da importação de clientes da lista crua."
- **O que existia**: a tela Importar (`routes/importar.tsx`) exigia planilha
  (.xlsx/.csv) **e** zip de PDFs juntos, obrigatórios os dois
  (`disabled={!planilha || !zip}`). O processamento (`lib/importacaoBrowser.ts`,
  `processarImportacaoNoBrowser`) rodava no navegador: parse dos dois
  arquivos, casamento PDF↔linha por nome, e pra CADA PDF casado, extração de
  Pix/valor/vencimento via `extrairDadosPix` (`lib/pixWorkerClient.ts` --
  fatia o PDF e manda página por página pro Cloudflare Worker de OCR, limite
  de 1MB por página nesse Worker). Só depois de tudo pronto, um `POST
  /importacao/lote` criava os clientes E um lote de disparo pronto, de uma
  vez.
- **O bug real**: embora o casamento PDF↔cliente em si fosse só por NOME
  (independente do resultado do Worker), a mesma ideia tinha vazado pra
  OUTRO lugar -- a tela Pix (`routes/pix.tsx`, extração "opção 1" no
  navegador, `extrair()`): se `extrairDadosPix` voltasse `null` (Worker sem
  achar Pix -- boleto grande demais pro limite de 1MB, layout raro, Worker
  fora do ar), a função retornava **antes** de sequer chamar
  `casarClientePorArquivo`/`uploadPdf` -- o PDF nunca era associado ao
  cliente só porque o Pix não foi achado, mesmo o casamento por nome nada
  tendo a ver com isso. Corrigido: `casarClientePorArquivo`/`uploadPdf`
  agora rodam sempre, com `dados` (pode ser `null`) passado direto pro
  terceiro parâmetro de `api.clientes.uploadPdf` -- passar `null`
  explicitamente (nunca `undefined`) é o que evita que `uploadPdf` reextraia
  via Worker de novo por conta própria (ver assinatura em `api.js`:
  `dadosPixPrecalculado !== undefined ? dadosPixPrecalculado : ...`). Só
  falha de verdade quando NEM Pix NEM cliente foram achados.
- **A decisão**: em vez de só ajustar o limite do Worker (que ia continuar
  existindo como ponto único de falha), removida a obrigatoriedade de
  planilha+zip por completo. Cadastro de cliente em massa e upload de PDF
  viraram dois passos INDEPENDENTES:
  1. **Colar lista de clientes** (`ConversorLista`, já existia como "0.
     Converter lista crua" -- virou "1." na tela) -- cria os clientes só com
     nome/telefone/valor/prazo, sem PDF nenhum, sem passar perto do Worker.
  2. **Subir PDFs soltos** -- reaproveita **sem nenhuma mudança de
     comportamento** o componente `UploadAvulsoFaturas`, que já existia (ver
     seção "Upload de faturas avulsas" no histórico deste arquivo) e já
     fazia EXATAMENTE o que foi pedido: casa cada PDF pelo nome do arquivo
     contra os clientes já cadastrados (nunca lê o conteúdo do PDF, nunca
     chama o Worker); não achando, o PDF fica pendente
     (`faturas_pendentes`) e é associado sozinho assim que um cliente de
     nome compatível for criado depois (`associarPendentesAoCliente`, ver
     `lib/faturasPendentes.js`). Extraído de `routes/clientes.tsx` pra
     `components/shared/UploadAvulsoFaturas.tsx`, reusado nas duas telas
     (Clientes E Importar) -- única fonte, nenhuma duplicação.
- **O que foi apagado** (ficou 100% morto depois da troca, nada mais
  referenciava): `frontend/src/lib/importacaoBrowser.ts` inteiro;
  `backend/src/services/importLote.js` inteiro
  (`processarImportacaoLotePronto`); as rotas `POST /importacao/upload-pdf` e
  `POST /importacao/lote` (viraram stubs 410, mesmo padrão já usado pro
  fluxo ainda mais antigo removido em 2026-08, pra front antigo em cache não
  falhar silenciosamente); `api.importacao.enviarLote`/`uploadPdf` no front.
  **O que ficou**: `GET /importacao/modelo` (`api.importacao.baixarModelo`)
  -- só serve um .xlsx de referência de colunas, não dependia do Worker nem
  do fluxo removido, e o botão "Baixar planilha exemplo" na tela Disparo
  também usa. `lib/pixWorkerClient.ts` e a extração da tela Pix continuam
  existindo normalmente -- o Worker não foi removido do sistema, só deixou
  de ser um pré-requisito pra ASSOCIAR um PDF a um cliente (continua sendo
  usado por quem quer extrair Pix/valor/vencimento automaticamente).
- **Efeito colateral aceito**: a tela Importar não cria mais um lote de
  disparo pronto automaticamente a partir da planilha+zip (isso dependia do
  fluxo removido). Montar um lote de disparo continua possível pelos
  caminhos que já existiam: seleção manual na tela Disparo, ou "Selecionar
  destinatários por lista colada" (`POST /clientes/identificar-lista`, ver
  seção própria acima).
- **[2026-09] Rate limit de novo, mesmo sintoma de antes**: "erro de
  requisição demais" + "failed to load resource" no F12 ao subir vários PDFs
  de uma vez. Causa: `POST /faturas/avulsas` (usada por `UploadAvulsoFaturas`,
  1 requisição por arquivo) continuava em `limiteSensivel` (30 req/5min) --
  ela nunca precisou de um teto mais alto ANTES desta mudança (era só uma
  conveniência pra 1-2 PDFs soltos), mas virou o único caminho de bulk
  upload de PDF depois que planilha+zip foi removido, e ficou de fora do
  fix anterior (ver seção "Rate limit bloqueava importação legítima de
  muitos clientes" acima), que na época só cobriu as 3 rotas que já eram
  bulk. Trocada pra `limiteImportacaoArquivo` (1000 req/10min), mesmo
  limitador das outras três.

- **Não testado end-to-end** (sem ambiente com `npm install`/rede neste trabalho) —
  só `node --check` (sintaxe) nos arquivos de backend tocados. Testar particularmente
  a extração no servidor num ambiente real do Render antes de confiar nela em
  produção (rendering de PDF com `@napi-rs/canvas` é a parte mais nova/arriscada
  desta rodada).


## [2026-12] Auditoria de performance e banda (backend + extensão EnnyChat + front)

Motivo: auditoria pedida pelo dono + "uso de banda ficou muito alto depois de inserir a extensão (EnnyChat)".
Tudo abaixo é retrocompatível: o backend tem **fallback** para o caminho antigo enquanto a migration não rodou.

### Migration nova: `Backend-Trabalho/migration-35-performance-agregacoes.sql` (RODAR no Supabase)
- Funções SQL (só `service_role`): `envio_resumos`, `dashboard_resumo`, `supervisor_resumo_operadores`, `clientes_por_disparo`,
  `clientes_stats_disparo`, `ennychat_pendencias`; mais 5 índices. Idempotente (pode rodar de novo).
- Validada num Postgres 16 local com dados de exemplo. **Não foi aplicada em nenhum projeto Supabase** pela sessão que a escreveu
  (nenhum dos projetos acessíveis era claramente o deste sistema; o "tablemax" estava pausado). Sem ela o sistema funciona pelo
  caminho antigo (mais lento e com mais tráfego) e loga `[agregacoes] função X não existe no banco`.
- Padrão `chamarRpc` (`src/lib/consultasAgregadas.js`): função ausente/erro/exceção → `{ indisponivel: true }` e a rota usa o
  caminho antigo; reverifica a cada 60s.

### Bug corrigido: contadores errados acima de 1000 linhas
- O PostgREST corta toda resposta em 1000 linhas ("Max rows"); `.limit(20000)` não resolve e `.in()` com ~150+ uuids estoura a URL.
  Contadores de lote/dashboard/supervisor somavam em JS sobre linhas truncadas (número errado e muito tráfego). Agora o banco soma
  (RPC) e o fallback pagina (`buscarTodos`) / divide em blocos (`emBlocos`) / filtra o dono por join (`envios!inner(usuario_id)`).
- Tela Clientes, filtro "recebeu disparo": antes mandava milhares de ids na URL e o erro era ignorado (zerava a contagem em
  silêncio). Agora `clientes_por_disparo` (RPC) com fallback.
- Filtro por tag vazio devolvia `[]` em vez de `{ itens: [], total: 0 }` (a tela quebrava). Corrigido.
- Chat: `/conversas/:id/mensagens` devolvia as 500 mensagens MAIS ANTIGAS; agora as 500 mais recentes (em ordem cronológica).
- `clientes.routes.js` tinha um byte NUL no meio do código (virava "binary" no git/grep); trocado por `\u0000`.

### Banda / consumo do backend
- **Auth** (`middleware/auth.js`): cache de sessão 60s por token (`AUTH_CACHE_TTL_MS`, `limparCacheAuth()`); o upsert em `perfis`
  só na primeira vez. Trade-off: sessão revogada continua valendo até 60s *neste processo* (1 instância no Render).
- **Token da extensão** (`lib/tokenExtensao.js`): cache de token válido 60s; limpo ao criar (revoga excedente) / revogar.
- **Baileys**: `makeCacheableSignalKeyStore` + leitura/gravação de chaves em lote em `supabaseAuthState.js` (antes 1 SELECT/UPSERT
  por chave, dezenas por mensagem). Sync de histórico (`messaging-history.set`) não baixa mais mídia (`processarMensagem(..., {baixarMidia:false})`).
- **Fila de disparo** (`dispatchQueue.js`): itens pendentes paginados; contador diário em memória.
- **Importação de lista** (`/clientes/importar-lista`): INSERT em lotes de 100; associa pendências só se existirem PDFs/Pix pendentes.
- `GET /envios/:id/itens` com select enxuto; busca com >150 ids → 400 (antes estourava a URL).
- Safras/tags: consultas em blocos/paginadas; consolidação itera `perfis`.
- Dashboard e supervisor: cache de 15s (`lib/cacheCurto.js`, dedupe de chamadas simultâneas).

### Extensão EnnyChat — por que a banda subiu e o que mudou (`routes/ennychat.routes.js`, `lib/ennychat/cliente.js`)
Causas: a extensão reenvia a MESMA ficha toda hora; cada envio fazia UPDATE incondicional em `clientes` (`ennychat_status_em`),
upsert incondicional em `ennychat_faturas`, `auth.getUser` + upsert em `perfis` por requisição, `/pendencias` baixava 3 tabelas
inteiras, `/lote` fazia consultas por item e o PDF subia inteiro mesmo já conhecido.
- `planejarSync`: mesmo status e carimbo com <6h → não regrava (`ennychat_status_em` agora = "desde quando está neste status",
  renovado a cada 6h); sem campos a mudar → sem UPDATE.
- `registrarStatusConhecido`: UPDATE condicional (`or status is null / neq`) — só grava se o status mudou **ou** o espelho
  `status_operador` ainda não é o esperado (o espelho precisa ser reaplicado quando todas as faturas viram pagas).
- `gravarFaturas`: assinatura em memória (30 min) pula o upsert idêntico; muda qualquer campo → grava.
- `/pendencias`: RPC `ennychat_pendencias` (≤100 linhas finais) com fallback legado; cache de 5s por usuário, invalidado por
  qualquer escrita nesta rota (inclui `PUT /config`).
- `GET /config`: `Cache-Control: private, max-age=30`; TTL interno da config 10s→60s (gravar a config invalida na hora).
- `/estado`, `/pix`, `/bloqueio`: selecionam só as colunas necessárias; `ultimoAnexo` só traz `verificacoes` no `/estado`.
- **Novo** `POST /faturas/:idExterno/anexo/checar` `{ anexo_id | sha256, origem? }` → `{ precisa_enviar, estado, motivo }`:
  a extensão pode perguntar ANTES de subir o PDF e evitar o upload repetido. Regra compartilhada com o upload (`deveReprocessar`).
- **A extensão em si (Chrome, "Voxcel Assistente") não está neste repositório** — para completar o ganho, no lado dela:
  (1) chamar `/anexo/checar` antes do `POST .../anexo`; (2) não reenviar `/faturas/sync` da mesma ficha se nada mudou
  (guardar hash local); (3) respeitar `Cache-Control` do `/config`; (4) usar `/lote` (até 50 fichas) em vez de sync individual.

### Bug corrigido: WhatsApp ficava em "conectando..." para sempre, sem QR — 2026-12
- **Causa**: o WhatsApp passou a recusar (HTTP 405, "Connection Failure") a versão do protocolo que vem fixa dentro do Baileys;
  o socket fechava antes de gerar o QR e o auto-reconnect reabria em loop imediato, então a tela só via "connecting". **Não** foi
  causado pelo cache de chaves da auditoria (reproduzido com e sem ele). Com a versão atual o QR sai em ~1,5s.
- **Correção** (`services/whatsapp.js`): busca a versão atual com `fetchLatestBaileysVersion()` ao conectar (cache 6h, timeout 8s,
  fallback para a do Baileys; `WA_VERSION="2,3000,1056491763"` fixa à mão). Em 405/428 o cache da versão é descartado.
  Reconexão automática: 1ª queda reconecta direto; as seguintes com espera crescente (2s…60s). Falha antes do socket existir
  (banco/credencial) volta o status para `disconnected` em vez de ficar preso em `connecting`. `GET /whatsapp/status` agora
  devolve `erro` (motivo da última queda) para diagnóstico.
- Se voltar a acontecer: ver o log do Render (`conexão fechada (statusCode=...)`) e o campo `erro` do status; 405 = versão,
  401 = sessão deslogada (escanear QR de novo).

### Frontend
- `src/lib/usePolling.ts`: polling auto-agendado (não empilha chamadas), pausa com a aba escondida e retoma ao voltar.
- `disparos.tsx` (progresso do lote): só o `/progresso` (leve) a cada tick; lote + itens só quando os números mudam; 3s rodando,
  10s pausado/agendado, para quando conclui (recomeça se o status do lote mudar).
- `historico.tsx`: mesmo hook (5s só com lote em andamento).
- `app-state.tsx` (status do WhatsApp): 3s só com QR/conectando; estável = 12s; pausa com aba escondida; backoff mantido.
- `api.js`: `options.headers` agora MESCLA (antes substituía e perdia o `Authorization`); timeout 90s (300s em upload/importação),
  mensagem clara em vez de "carregando" infinito.
- Não alterado de propósito: a carga da carteira inteira de clientes em `app-state` (decisão documentada acima).

### Testes
- Backend: `node --test $(find src -name "*.test.js")` → 137 testes passando (novos: `cacheCurto`, `consultasAgregadas`,
  upsert repetido não regrava, `/anexo/checar`). O helper `servidor()` de `ennychat.rotas.test.js` limpa os caches de processo.
- Front: `vite build` ok; `tsc` com os mesmos 9 erros que já existiam (nenhum novo).

### Disparo sem pré-cadastro: lista crua, números e planilha cadastram quem falta — 2026-12
Pedido do operador: ao colar a lista crua em "Novo disparo" o cliente NÃO precisa estar cadastrado antes — ele só precisa receber o
disparo, e se não existe é cadastrado na hora ("é a mesma lista que uso para subir os clientes"). Vale para lista crua, números e planilha.
**Isto substitui duas decisões antigas**: "Colar lista" não é mais "sem efeito colateral" e "Colar números" não gera mais itens avulsos
(`cliente_id = null`) — agora cria clientes reais.
- **Núcleo**: `Backend-Trabalho/src/lib/cadastroEmLote.js` → `cadastrarOuLocalizar({ supabase, usuarioId, itens, existentes, variantes })`.
  Regra de duplicata igual à importação (mesmo telefone OU mesmo contrato = já existe), mas em vez de só pular, devolve o id do
  cadastro existente. `variantes: true` também trata como igual o telefone com/sem o 9º dígito. Insere em lotes de 100 com
  fallback linha a linha; 23505 (concorrência) vira "localiza o existente". Grava sempre `campanha = 'cobranca'` (nunca Ativação Chip).
- **Colar lista**: `POST /clientes/identificar-lista` com `cadastrar_novos: true` → o que não casou por nome/contrato é cadastrado com
  os dados da própria lista (nome, telefone(s), contrato, valor, prazo, FPD/SPD); telefone que já existe em outro cadastro reutiliza
  esse cadastro. Resposta ganhou `cadastrados`, `erros_cadastro` e `novo: true` nos itens. Bloco sem telefone não dá para cadastrar
  (continua em `nao_encontrados`). Sem a flag o endpoint continua sem efeito colateral.
- **Colar números**: novo `POST /clientes/resolver-telefones { telefones }` → localiza (por telefone, com/sem 9) ou cadastra cada
  número com nome provisório `Cliente (11) 99999-9999` (corrigir depois na tela Clientes). Busca só os telefones da lista (não
  baixa a carteira). Devolve `itens[{cliente_id, ...}]`; a tela adiciona ao lote como qualquer seleção de clientes.
- **Planilha**: já cadastrava; agora manda todas as linhas para `POST /clientes/importar-lista`, que devolveu a ganhar `clientes[]`
  (id de cada linha, novo ou já cadastrado) — sem recarregar a carteira inteira e sem depender da lista local (que podia estar velha).
- **Front** (`routes/disparos.tsx`): removido o modo "números avulsos" (estado `telefonesAvulsos`, aviso de variáveis vazias, bloqueio
  de "só Pix"); as três entradas só somam `cliente_id` ao `selecionados`. Como são clientes de verdade, `{{nome}}`/`{{valor}}`… funcionam
  (nome provisório para quem entrou só pelo número) e a elegibilidade/bloqueio por tag-status (Pago/Cancelado/Fraude) agora vale também para números.
- **Atenção ao modo**: o modo padrão da tela é "livre" (não exige PDF/Pix) — recomendado para esses clientes recém-cadastrados, que
  ainda não têm PDF. Em "com PDF"/"só Pix" quem não tem PDF/Pix fica de fora e aparece em "fora do disparo", como sempre.
- `POST /envios` com `telefones` (avulsos, sem cliente) continua existindo na API, mas a tela não usa mais.
- Testes: `src/routes/clientes.disparoLista.test.js` (lista nova/existente/telefone em outro cadastro, números com/sem 9º dígito,
  idempotência, importar-lista devolvendo ids).

### Planilha de Pix: casar por OS + vencimento + CPF (aba sem coluna de nome) — 2026-12
Sintoma: "Atualizar Pix na planilha" ignorava abas ("sem coluna CLIENTE") — ex.: **PGT CLARO** (colunas `NR_CONTRATO`, `CPF`, `DAT_VENCIMENTO2`,
sem nome) — e a aba **PGT** tem um cabeçalho antigo esquecido na linha 1 por cima do novo (colunas em outra ordem).
- **Regra nova** (`casarPlanilhaPix.ts` **e** `integracoes/google-sheets/PixPlanilha.gs`, manter iguais): aba vale com
  OS + VENCIMENTO + (CLIENTE **ou** CPF). Prioridade por linha: 1) OS+venc+nome; 1b) OS+venc+**CPF**; 2) OS+venc (Pix único). OS sozinha continua
  não bastando. CPF desempata PDFs de mesma OS+vencimento e Pix diferentes (antes: "ambíguo", célula vazia).
- **CPF tolerante** (`cpfBate`): só dígitos; vale se iguais após completar zeros à esquerda (11/14), ou se o mais curto (≥ 6 dígitos) aparece,
  na ordem, dentro do mais longo — cobre zero à esquerda perdido pelo Excel, dígito faltando e CPF mascarado do PDF ("***.456.789-**").
  CPF nunca é a única chave (só junto com OS + vencimento). Colunas aceitas: `CPF`, `CPF_CNPJ`, `CPF/CNPJ`, `CNPJ`, `Documento`.
- **Cabeçalho empilhado**: se a linha logo abaixo do cabeçalho achado também é um cabeçalho completo, vale a de baixo (a que está sobre os dados).
- Aba **"Log Pix"** (log do script) agora é ignorada também no upload manual do site (o script já a ignorava).
- **De onde vem o CPF da extração**: lido no texto do PDF (`textoCabecalhoPdf.ts`: só após o rótulo "CPF"/"CPF/CNPJ", nunca "CNPJ" sozinho, que é do
  emissor; só dígitos visíveis) → `pix_extracoes.cpf` (**migration-36**, rodar no Supabase; sem ela o backend grava sem o CPF) → fallback: `clientes.cpf`
  do cliente vinculado. O Worker de OCR não devolve CPF (só texto digital/OCR local). **Extrações antigas não têm CPF** — para elas vale OS + vencimento (regra 2);
  para ganhar o CPF é preciso reenviar os PDFs em /pix.
- **Dado pessoal**: o CPF é guardado só com os dígitos que aparecem no PDF (podem ser parciais) e vai para o Apps Script (a planilha já tem CPF). A lista crua
  continua NÃO guardando CPF (decisão antiga mantida).
- **Ação manual obrigatória**: reimplantar o Apps Script no Google (colar o novo `PixPlanilha.gs` e "Implantar > Gerenciar implantações > Nova versão"), senão
  o botão "Atualizar Pix na planilha" (que roda no script) continua com a regra antiga. O upload manual no site já usa a regra nova.
- Testes: `casarPlanilhaPix.check.ts` (+PGT CLARO, cabeçalho empilhado), `PixPlanilha.check.mjs`, `textoCabecalhoPdf.check.ts`, backend `extracoesPlanilha.test.js`.

### Correção: aba com vários cabeçalhos ("PGT") lida errada pelo "cabeçalho empilhado" — 2026-12
Achado ao conferir o relatório CSV do botão "Atualizar Pix" com a planilha: a aba **PGT** tem **3 cabeçalhos com colunas em ordem diferente** — linha 1
(antigo, esquecido), linha 2 (`NR_CONTRATO, CPF, NOME DO CLIENTE…`, vale para as linhas 3-41) e linha 46 (`contrato, CLIENTE, VENCIMENTO, Código PIX…`, vale
para as linhas 47+). A regra "cabeçalho empilhado" da rodada anterior aplicava o cabeçalho da linha 2 à aba inteira: 210 de 249 linhas da PGT foram lidas com a
coluna errada (OS = data de ativação, vencimento vazio) e saíram como "sem PDF extraído". Nada foi gravado errado na planilha (as células ocupadas não são
sobrescritas), mas 210 linhas ficaram sem processar e o relatório trouxe OS inválidas (ex.: `2720260000000300`).
- **Correção** (`casarPlanilhaPix.ts` **e** `PixPlanilha.gs`): a aba é varrida INTEIRA em **blocos de cabeçalho** — cada linha com OS + VENCIMENTO + (CLIENTE ou CPF) abre
  um bloco que vale até o próximo cabeçalho; cabeçalhos em linhas seguidas são um só (vale o de baixo). Cada bloco acha a sua própria coluna de Pix.
  Resultado na planilha real: PGT lê as 249 linhas certas (221 já com Pix, 19 com anotação, 9 sem extração), PGT CLARO 225 linhas — idêntico ao relatório.
- **Coluna de Pix**: passa a valer se for só Pix/vazia **ou** se ≥ 2/3 dos preenchidos forem Pix (a PGT tem 23 Pix e 7 anotações "pago cli"/"Renegociacao" na coluna
  PIX; antes isso criava uma coluna "COD PIX" nova e espalhava os Pix). Anotações nunca são sobrescritas. Coluna sem nenhum Pix e com outro texto continua não valendo.
- Relatório: a coluna Cliente de abas sem nome mostra o CPF **mascarado** (`CPF …1234`), pois o CSV é compartilhado.
- **Reimplantar o Apps Script de novo** (nova versão) para valer no botão.
- Leitura do relatório de 474 linhas: PGT CLARO — todas as 225 linhas batem com a planilha (linha/OS/vencimento); 71 preenchidas só por OS + vencimento (as extrações ainda
  não têm CPF); 33 "OS bate, vencimento não" = 25 PDFs de mês anterior + 15 PDFs sem vencimento lido (reenviar em /pix para ganhar vencimento/CPF).

### Planilha de Pix: REGRA INEGOCIÁVEL — OS igual E vencimento EXATAMENTE igual — 2026-12
Decisão do supervisor (definitiva): o Pix **só** casa com uma linha da planilha se a **OS bater** e o **vencimento for exatamente igual**. Esses dois critérios não são remediáveis.
- Foi implementada e **removida no mesmo dia** uma tolerância indevida (linha SPD aceitando o PDF do "mês anterior" e PDF sem vencimento lido casando por nome/CPF). **Não reintroduzir.**
  Hoje, em `casarPlanilhaPix.ts` e `PixPlanilha.gs`, o conjunto de candidatas é SEMPRE `vencimento do PDF === vencimento da planilha`; sem isso, a linha fica "divergente"/vazia.
- Nome e CPF só **escolhem entre PDFs de mesma OS + mesmo vencimento** (e o CPF só vale com o vencimento exato); nunca substituem OS/vencimento.
- Testes que garantem a não-tolerância: `casarPlanilhaPix.check.ts` e `PixPlanilha.check.mjs` (mês anterior SPD e FPD, 1 dia de diferença, vencimento não lido: nenhum casa).
- O relatório mostra por que não casou (vencimento do PDF, "não lido", DICA de PDF do mesmo cliente com outro Código). **Reimplantar o Apps Script** para a versão sem a tolerância valer no botão.
- Se uma versão do script com a tolerância chegou a rodar: no relatório, procurar `mês anterior` / `vencimento do PDF não lido` na coluna Detalhe (e na aba "Log Pix", coluna Critério) — esses Pix foram gravados com vencimento diferente e devem ser conferidos/apagados.

### Diagnóstico "subi o PDF certo e não casou" — 2026-12
Relato: PDF subido por /pix, OS/vencimento/nome certos na planilha e mesmo assim a linha não recebia o Pix. Da análise do código/relatório não dá para saber qual etapa falha
(sem acesso ao banco/PDF): o casamento exige que a **extração** tenha `codigo` (OS) e `vencimento` lidos do PDF, e a tela /pix **não mostrava** esses dois campos
(`GET /pix` nem os devolvia) — o operador só descobria depois que a linha não casou. Em vez de adivinhar, o sistema agora se explica:
- **/pix**: cada linha mostra `Código: … · Venc.: …` (o que foi lido do PDF). Sem Código: "não lido — não vai casar na planilha" (em amarelo). `GET /pix` devolve `codigo` e `nome`.
- **Relatório da planilha** (site e Apps Script): linha "sem PDF extraído" ganha **DICA** quando existe PDF do mesmo cliente (por nome ou CPF) extraído com outro Código ou sem Código:
  `DICA: PDF "X.pdf" (Código lido: 22067041, vencimento lido: não lido) -- mas a OS da planilha é 22067040: confira…`. A dica só explica, nunca casa sozinha.
- Backend: `extracoesParaPlanilha` também envia (até 3000) as extrações **sem Código** só para as dicas; o casamento continua ignorando-as.
- Causas prováveis a conferir pela dica: Código lido errado pelo OCR (1 dígito), Código não lido (extração fica fora da planilha), vencimento não lido, PDF com nome de um cliente e
  fatura de outro (já visto: `VERA MOREIRA DA SILVA.pdf` com a fatura do WELBER), ou PDF de outro mês.
- Os 95 PDFs reais de teste (Claro) são **imagem pura**: o CPF só viria do texto do PDF, então para eles o CPF não é lido (ver seção do CPF acima).

- **[2026-12] /pix: coluna "Vencimento"** (vencimento lido do boleto, em destaque; "não lido" em amarelo quando não foi lido). O Código (OS) continua em linha pequena sob o nome do arquivo.
  Os dois são o que a planilha usa para casar (OS igual + vencimento exatamente igual).

### Leitura própria do cabeçalho do boleto — Fase 1 — 2026-12
Relato: PDFs subidos saíam sem OS e/ou sem vencimento (caso "Sônia": OS sem vencimento); a leitura dependia do Worker externo (OCR.space: limite/instabilidade).
Spec: `docs/superpowers/specs/2026-12-09-leitura-propria-fase1-design.md`.
- **Bug de desenho achado**: `extrairCamposDoBoleto` retornava assim que o Worker achava o Código; se o vencimento não vinha, nenhuma outra etapa o tentava.
- **Nova ordem** (`camposBoleto.ts`): texto embutido → **OCR local** (principal; 95/95 Códigos, 92/95 vencimentos, 0 errados nos 95 PDFs reais) → Worker (**reserva**).
  **Junção por campo**: cada etapa só preenche o que falta; campo lido não é sobrescrito. Worker só se faltar Código/vencimento. `VITE_WORKER_MODO`: `reserva` (padrão),
  `complemento` (também valor/linha digitável, 1 tentativa) ou `desligado`.
- **OCR sem CDN**: `scripts/copiar-tesseract.mjs` (roda em `dev`/`build`) copia worker + motor WASM LSTM + `por.traineddata.gz` para `public/tesseract/` (gitignored, ~13MB, o navegador baixa só
  1 motor + o modelo uma vez). Valida no Chromium: 0 requisições ao jsDelivr. Cai no CDN só se os arquivos não existirem. Dependência nova: `@tesseract.js-data/por` (dev).
- **Motivo da falha**: `motivo` = `codigo_nao_lido` | `vencimento_nao_lido` | `codigo_e_vencimento_nao_lidos` (+ `;ocr_local_indisponivel`, `;worker_falhou`) → `POST /boletos/salvar-pix`
  (`leituraMotivo`) → `pix_extracoes.leitura_motivo` (**migration-37**, opcional; o backend grava sem ela se a coluna não existir) → tela /pix mostra o motivo em amarelo.
  `ocrLocal.lerCabecalhoPorOcr` agora lança se o Tesseract não carregar.
- **Limite**: o OCR local não lê valor nem linha digitável; em `reserva`, quando o OCR local resolve sozinho, esses campos ficam vazios (use `complemento` se precisar deles).
- **Não validado com os PDFs reais deste caso** (não recebi o da Sônia): validado com fakes/testes, e o carregamento do OCR do próprio site no Chromium. Para validar de verdade: reenviar os PDFs em /pix.
- Fase 2 (pendente): medir, desligar o Worker, OCR em paralelo (2–3 leitores), ler valor/linha digitável localmente.

#### Fase 1 — validação com PDFs reais e correção do OCR local (os 4 PDFs de `testes/pdfs/`) — 2026-12
Rodando o pipeline real (OCR local, Node, sem Worker) nos 4 PDFs (Sônia, Natália, Adriano, Marcelo — faturas Claro impressas do navegador, imagem pura, a **página 1 é um folheto
explicativo** e a fatura de verdade começa na página 2):
- **Antes**: Código lido em 2 de 4, **vencimento em 0 de 4**. Causa: o OCR geral lia o cabeçalho certo, mas a releitura por região (caixa alta demais, pegava também a linha
  "CPF/CNPJ"/"Forma de Pagamento" embaixo, em modo linha única) devolvia vazio; e o leitor parava no 1º Código achado, sem completar o vencimento nas outras páginas.
- **Correção** (`ocrLocal.ts`): quando a releitura por região falha, usa a palavra que o OCR geral achou **logo abaixo do rótulo** ("Código"/"Vencimento") e a **confirma relendo só a
  caixa dela** (3 ampliações, só dígitos e "/"; ≥ 2 leituras iguais à do OCR geral — duas fontes independentes). Junta as páginas 1–3 (1ª leitura de cada campo vale; para quando tem
  Código e vencimento). Rejeita Código só de zeros ("000/000000000", exemplo do folheto) e vencimento inválido ("XX/XX/XXXX"). Lê o CPF/CNPJ abaixo do rótulo (só desempate). Nome sem lixo no começo.
- **Depois**: 4/4 Códigos e 4/4 vencimentos certos (conferidos a olho nos PDFs), 0 errados, ~2 s por PDF. CPF lido em 2 de 4 (melhor esforço).
- **Script permanente**: `node --experimental-strip-types scripts/validar-leitura-pdfs.ts [pasta]` lê os PDFs da pasta (padrão `testes/pdfs`) com o mesmo pipeline do navegador, compara com
  `esperado.json` e sai com erro se algum campo sair ERRADO ou faltar. Usa `pdfjs-dist` legacy e `@napi-rs/canvas` do `Backend-Trabalho/node_modules` (ou `BACKEND_NODE_MODULES`).
  Para novos casos: pôr o PDF na pasta e o valor conferido em `esperado.json`.
- **Privacidade**: esses PDFs têm nome, endereço e CPF de clientes reais e estão no repositório (em `testes/pdfs/`). Se o repositório for público ou compartilhado, trocar por PDFs anonimizados e
  apagar do histórico.

#### Leitura própria — Fase 2 — 2026-12
Medido com **21 PDFs reais** (4 de `testes/pdfs/` + 17 de um zip de teste; todos Claro impressos do navegador, imagem pura; conferidos a olho): **Código 21/21, vencimento 21/21, valor 16/21, 0 errados**, ~2 s/PDF.
- **Worker externo DESLIGADO por padrão** (`VITE_WORKER_MODO` = `desligado` | `reserva` | `complemento`; antes `reserva`). Se o OCR local não carregar, a tela mostra "o leitor do navegador não carregou"
  (para voltar ao Worker como reserva: `VITE_WORKER_MODO=reserva` na Vercel).
- **OCR em paralelo**: `ocrLocal.ts` tem um pool de leitores (`AmbienteOcr.maxParalelo`; o navegador usa 2 com 4+ núcleos, senão 1; cada leitor = 2 workers do Tesseract ≈ 200MB). Um PDF usa um leitor do começo ao fim
  (o worker "geral" troca de modo no meio do PDF). 17 PDFs: ~38 s sequencial → ~22 s com 2.
- **Valor** agora é lido localmente (`{{valor}}` das mensagens): palavra abaixo do rótulo "Valor" confirmada relendo a caixa; se o OCR geral nem lista o número (letra grande/negrito), lê a caixa abaixo do rótulo 3x
  (só dígitos, "," e ".") e exige ≥ 2 iguais. Quando não lê (5 de 21), o campo fica vazio e a mensagem usa o valor do cadastro. **Linha digitável não é lida** (só é guardada no cliente, nunca usada em mensagem).
- **CPF NÃO é lido pelo OCR**: nos 17 PDFs o OCR trocou `7` por `1` num CPF e a releitura repetiu o mesmo erro (erro sistemático da fonte). Um CPF errado guardado é pior que nenhum; o casamento da planilha
  não precisa dele (OS + vencimento exatos). (A leitura pelo texto embutido do PDF, para PDFs digitais, continua existindo.)
- Script: `node --experimental-strip-types scripts/validar-leitura-pdfs.ts <pasta|zip> --paralelo=2` (confere Código/vencimento/valor; sai com erro se algo sair ERRADO ou faltar Código/vencimento).
- **Dados pessoais**: o zip de 17 PDFs (`teste[.zip` na raiz, enviado ao repositório pelo dono) e `testes/pdfs/` têm nome/endereço/CPF de clientes reais. Os valores esperados do zip NÃO foram commitados.
  Recomendado: anonimizar ou tirar esses PDFs do repositório e do histórico.

### Bug corrigido: `invalid input syntax for type numeric: "100,20"` ao subir PDFs em /pix — 2026-12
Depois que o valor passou a ser lido pelo OCR local (Fase 2, Worker desligado), ele chega no formato do boleto ("100,20", "1.234,56"). `clientes.valor` é
`numeric`: o `POST /clientes/:id/pdf` (e a propagação do Pix) recusava, e a tela /pix mostrava a falha ("3 com sucesso, 3 com falha"). Correção no backend:
`propagarDadosFatura` (`lib/faturaPropagacao.js`) normaliza o valor com `lib/valorMonetario.js` (`"100,20"`→`"100.20"`, `"1.234,56"`→`"1234.56"`, lixo é omitido,
nunca derruba a gravação). `pix_extracoes.valor` é `text` e continua guardando o texto como lido. Testes: `valorMonetario.test.js`.

### Extrator local (`Front-Trabalho/extrator-local/`) — 2026-12
Para lotes de centenas de PDFs: ferramenta Node que roda no PC do operador, lê com todos os núcleos e envia ao site pelas MESMAS rotas da tela /pix
(`/boletos/salvar-pix` e `/clientes/:id/pdf`), então o sistema não distingue — Pix extraídos, planilha ("Atualizar Pix") etc. funcionam igual.
- **Leitura idêntica à do navegador**: importa `src/lib/camposBoleto.ts` + `ocrLocal.ts` (texto embutido → OCR local, Worker externo `desligado`) e `lib/pixQr.mjs`
  (QR do Pix em Node, mesma estratégia do `pixExtractor.ts`/`extratorServidorPix.js`, com CRC; passadas da mais barata para a mais cara em TODAS as páginas —
  a pág. 1 costuma ser folheto sem Pix). Threads (`worker_threads`, `lib/thread.mjs`) lêem 1 PDF cada; sugestão `núcleos−1` (limitada pela RAM, ~700 MB/leitor).
  Medido (4 núcleos, 17 PDFs reais): 88 s (1 leitor), 49 s (2), 31 s (3), 29 s (4); Pix 17/17, Código 17/17, vencimento 17/17.
- **Envio** (`lib/site.mjs`): login Supabase (e-mail/senha; senha não é salva), casa o arquivo com o cliente pelo nome (`casarClientePorArquivo`, mesma regra do site),
  guarda o PDF no cliente (opcional) e grava a extração. Fila única a ~1,5 req/s (backend limita 600/5 min); 429/5xx/rede com nova tentativa; token renovado sozinho.
- **Retomável**: `dados/enviados.json` (conteúdo+nome) evita duplicar ao repetir; "Só extrair" gera tabela/CSV sem enviar.
- **Segurança**: só 127.0.0.1, confere Host/Origin, exige `X-Extrator`. `dados/` e `node_modules/` ficam fora do git; nunca commitar PDFs de clientes.
- Teste: `npm run teste` (site de mentira local + PDFs de `testes/pdfs`).
- **Lista acumulativa (2026-12)**: escolher/arrastar/colar caminho só ADICIONA PDFs em espera (`POST /api/fonte` acumula; repetidos por caminho ou conteúdo+nome são ignorados; `POST /api/limpar-lista` zera); a leitura só começa no "Iniciar (N na fila)". Dá para juntar PDFs de várias pastas e adicionar mais depois de um lote concluído.
- **Versão portátil (2026-12)**: `extrator-local/empacotar.mjs` monta `dist/Extrator-Local-win32-x64.zip` (~65 MB) com `node.exe` oficial (baixado de nodejs.org, SHA-256 conferido), `npm ci --os=win32 --cpu=x64` (binário do `@napi-rs/canvas` para Windows), os 4 módulos de `src/lib` que a leitura reaproveita e `INICIAR.bat`; `.github/workflows/extrator-portatil.yml` gera o mesmo zip no GitHub (Run workflow). Testado aqui: pacote enxuto/relocado rodando o teste de ponta a ponta com Node Linux; **o `.exe`/Windows em si não foi executado** (sem Windows no ambiente) nem se sabe se a TI da empresa permite rodá-lo.


### Worker externo (OCR.space / `processo-de-pdf`) APOSENTADO — 2026-12
Todo o código que chamava o Worker foi removido do site (`pixWorkerClient.ts`: recorte de cabeçalho, `chamarWorker`, `VITE_WORKER_URL`, `VITE_WORKER_MODO`) e de `camposBoleto.ts` (sem modos reserva/complemento, sem retentativas). Nada do PDF sai mais do navegador (nem do extrator local).
A leitura é só: texto embutido → OCR local (Tesseract.js do próprio site) + QR do Pix. `VITE_WORKER_URL`/`VITE_WORKER_MODO` na Vercel não fazem mais nada (podem ser apagadas); o Worker no Cloudflare pode ser desativado.
- **Diagnóstico visível**: quando o OCR não carrega, o motivo gravado em `pix_extracoes.leitura_motivo` e mostrado na tela de Pix leva o erro real, ex. `codigo_e_vencimento_nao_lidos;ocr_local_indisponivel:failed_to_fetch_cdn_failed_to_fetch` → "Código e vencimento não lidos — o leitor do navegador não carregou (failed to fetch cdn failed to fetch)". O backend aceita `^[a-z0-9_;:]{1,160}$`.
- **Carga do OCR com limite (45 s por caminho; 3 caminhos: site .gz, site sem compressão, CDN)**: antes, se o idioma/motor do OCR fosse bloqueado (rede, política da empresa, extensão), o Tesseract.js NÃO rejeitava — a leitura ficava parada sem dizer nada (reproduzido no Chromium abortando `/tesseract/lang/*`: "TypeError: Failed to fetch" solto e nada mais). Agora cada caminho estoura em 45 s com motivo `…tempo esgotado ao carregar`.
- Verificado no Chromium com o build de produção e PDFs reais (1 a 1 e 3 em paralelo): Código e vencimento lidos em todos; o código de leitura em si não tinha defeito.

### Extração mais rápida + relatório do lote na tela /pix — 2026-12
**Regra do trabalho: nenhuma função perdida.** Todas as estratégias de leitura (texto embutido, OCR local com confirmação por 3 leituras, QR nativo/canto/blocos/página inteira, casamento por nome, upload do PDF, modo servidor, verificação) continuam. Comparação com a versão anterior nos MESMOS 21 PDFs reais, no Chromium: Pix, Código, vencimento, valor e nome **idênticos** em todos; 35,9 s → 22,2 s com 2 leitores (−38%), 21,1 s com 3 (máquina de 4 núcleos).
O que mudou para ficar mais rápido:
- **Pool contínuo** (`loteExtracao.ts: processarComPool`) no lugar de pacotes de 10 com 3 PDFs por vez: cada PDF que termina já puxa o próximo (antes cada pacote esperava o mais lento). Vale para o upload e para a "verificação".
- **Leitores por hardware** (`leitores.ts`): metade dos núcleos (máx. 6; máx. 2 com ≤ 4 GB), ajustável na tela ("PDFs lidos ao mesmo tempo": Automático ou 1–8, salvo no navegador). Alimenta o OCR (`maxParalelo`) e o pool do leitor de QR (máx. 4, sempre 1 núcleo livre).
- **Aquecimento do OCR** (`aquecerOcr`): ao escolher os PDFs, o Tesseract (worker + motor + idioma) já carrega em segundo plano.
- **QR: passadas do mais barato ao mais caro em TODAS as páginas** (`pixExtractor.ts` e `.worker.ts`): direto → blocos → completo. A pág. 1 das faturas da Claro é folheto sem Pix e a varredura em blocos rodava nela inteira (~1,5 s/PDF). Mesmas estratégias, mesmo resultado.
- **Casador de clientes indexado** (`clienteMatch.ts: criarCasadorPorArquivo`): normaliza os nomes uma vez (antes, a cada arquivo); resultado idêntico ao `casarClientePorArquivo` (`clienteMatch.check.ts`).
- Resiliência nova: se o PDF não puder ser anexado ao cliente (rede/servidor), o Pix AINDA é salvo e o aviso fica no detalhe da linha (antes o arquivo inteiro falhava e a planilha ficava sem o Pix).
**Relatório do lote** (`components/pix/RelatorioLote.tsx`, `lib/useLoteExtracao.ts`): substitui o "N / M processados" de uma linha. Uma linha por PDF (situação, Código, vencimento, valor, nome lido, cliente casado, detalhe com o motivo/erro e o tempo), contadores, andamento com PDFs/min e tempo restante, filtros (Salvos / Sem cliente / Sem Pix / Falhas / Falta Código-vencimento), busca, **CSV**, e **"Tentar de novo as falhas"** (guarda os File do lote). `extrairDadosPixCompleto` devolve também o que o OCR leu mesmo sem Pix. Atualiza a tela no máx. a cada 150 ms (centenas de PDFs). O modo servidor usa o mesmo relatório.
**Tabela "Extrações"**: Código, Vencimento e Valor viraram colunas próprias (antes empilhados sob o nome do arquivo, o que dava uma coluna única, alta e estreita).
Testado: `loteExtracao.check.ts`, `leitores.check.ts`, `clienteMatch.check.ts`; Chromium com o build de produção e PDFs reais (comparação velho × novo); tela /pix real com API e Supabase simulados (nada sai para o backend de verdade): envio, "sem cliente", PDF recusado com Pix salvo, falha isolada, filtros, busca, CSV, reprocessar falhas.

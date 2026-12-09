import { supabase } from './supabaseClient';
import { extrairDadosPixViaWorker } from './lib/pixWorkerClient';

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:3333/api';

// Origem "crua" do backend, sem o sufixo `/api` -- necessária pra montar a
// URL do proxy de arquivos (ver comentário grande logo abaixo). `BASE_URL`
// SEMPRE termina em `/api` por convenção do projeto (ver .env.example e
// CLAUDE.md), então isso é seguro.
const API_ORIGIN = BASE_URL.replace(/\/api\/?$/, '');

// Uploads grandes (PDFs/planilhas) e importações pesadas passam `timeoutMs` maior; o padrão cobre o backend acordando do sono (Render free).
const TIMEOUT_PADRAO_MS = 90_000;
const TIMEOUT_UPLOAD_MS = 300_000;

async function request(path, options = {}) {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData?.session?.access_token;

  // [2026-12] Antes `{ headers, ...options }` deixava `options.headers` SUBSTITUIR tudo (inclusive o Authorization). Agora mescla.
  const { headers: extra, timeoutMs = options.body instanceof FormData ? TIMEOUT_UPLOAD_MS : TIMEOUT_PADRAO_MS, signal, ...resto } = options;
  const headers = {
    ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(extra || {}),
  };

  // [2026-12] Timeout: sem isso, backend dormindo/travado deixava a tela "carregando" para sempre (e o polling empilhado).
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), timeoutMs);
  if (signal) signal.addEventListener('abort', () => controle.abort(), { once: true });
  try {
    const res = await fetch(`${BASE_URL}${path}`, { ...resto, headers, signal: controle.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Erro na requisição');
    return data;
  } catch (err) {
    if (err?.name === 'AbortError' && !signal?.aborted) throw new Error('O servidor demorou demais para responder. Tente novamente.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Monta `?a=1&b=2` ignorando valores vazios/nulos. */
function qs(params) {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.append(key, String(value));
  }
  const str = search.toString();
  return str ? `?${str}` : '';
}

/** Baixa um arquivo servido pela API (exportações CSV/XLSX, planilha modelo). */
async function download(path, fallbackName) {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData?.session?.access_token;
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error('Não foi possível gerar o arquivo');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// [2026-08] PROXY DE ARQUIVOS: `pdf_url`/`anexo_url` que vêm da API não são
// mais links diretos pro Supabase Storage -- são paths relativos deste
// backend (ver Backend-Trabalho/src/routes/arquivos.routes.js), pensados
// pra esconder o domínio do Supabase da barra de endereço do navegador.
//
// Só que um `<a href="/api/arquivos/...">` ou `<img src="/api/arquivos/...">`
// comum NÃO funcionam pra isso: a rota exige `Authorization: Bearer
// <token>`, e nem navegação de link nem carregamento de `<img>`/`<audio>`
// conseguem anexar headers -- só `fetch` (chamado do JS) controla isso. Duas
// funções cobrem os dois jeitos de usar isso no app:
//
//   - `abrirArquivoProtegido(path)`: pra cliques que devem ABRIR o arquivo
//     numa nova aba (link "Ver PDF", documento no chat). Chamada num
//     onClick.
//   - `buscarBlobUrlProtegida(path)`: pra exibir o arquivo INLINE na própria
//     página (`<img src>`, `<audio src>` -- ex: miniatura de foto e player
//     de áudio no chat). Devolve a blob URL pronta; quem chama decide o que
//     fazer com ela (ver `MidiaProtegida` em routes/chat.tsx).
//
// Em ambos os casos a barra de endereço (se o usuário abrir em nova aba)
// mostra só "blob:https://seu-dominio/<uuid>", nunca o domínio do Supabase.
//
// `pdfUrlOuPath` pode ser:
//   - um path relativo (o formato novo, ex: "/api/arquivos/faturas/x.pdf")
//     -- é o caso normal a partir de agora.
//   - `null`/`undefined` -- ignorado silenciosamente (mesmo padrão que o
//     resto do app já usa pra "sem PDF ainda").
// Não aceita mais URL absoluta do Supabase como entrada válida -- se algum
// dado antigo em cache/estado local ainda tiver isso, a chamada ao backend
// (que é sempre relativa a BASE_URL) vai falhar de forma visível (erro
// tratado por quem chama) em vez de silenciosamente vazar a URL do Supabase
// de novo.

/** Busca o arquivo autenticado e devolve uma blob URL local pronta pra usar
 * em `src`/`href`. Quem chama é responsável por `URL.revokeObjectURL` se
 * quiser liberar a memória antes do componente desmontar (opcional -- o
 * navegador libera sozinho quando a página/aba fecha). */
/** Busca o arquivo autenticado e devolve o `Blob` cru -- pra quem vai
 * PROCESSAR o conteúdo (ex: reler o QR do Pix) em vez de exibir/baixar.
 * Mesmo padrão de auth de `buscarBlobUrlProtegida`, mas sem criar uma blob
 * URL (que só serve pra `src`/`href`, não pra passar pro extrator). */
export async function buscarBlobArquivoProtegido(pdfUrlOuPath) {
  if (!pdfUrlOuPath) return null;
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData?.session?.access_token;
  // [bug corrigido] `pdfUrlOuPath` já vem com o prefixo `/api` embutido
  // (urlProxyArquivo, backend/src/lib/supabase.js: "/api/arquivos/...").
  // Concatenar com `BASE_URL` (que TAMBÉM termina em `/api`) gerava
  // "/api/api/arquivos/..." -- 404 em toda chamada, sempre, silenciosamente
  // engolido pelo try/catch de quem chamava (ex: "Rodar verificação" em
  // routes/pix.tsx, que por isso nunca baixava/renderizava PDF nenhum e só
  // parecia "rodar" sem achar nada). Usa a origem sem `/api` aqui.
  const res = await fetch(`${API_ORIGIN}${pdfUrlOuPath}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`falha ao baixar PDF (${res.status})`);
  // [2026-10] SEGURANÇA: o blob: abre NA ORIGEM DO APP. Se o tipo fosse
  // HTML/SVG (arquivo vindo de remetente do WhatsApp), o script rodaria aqui
  // e leria a sessão do localStorage. Só tipos que o navegador não executa
  // mantêm o tipo; o resto vira binário (download). O backend já faz o
  // mesmo -- isto é a segunda barreira.
  const blob = await res.blob();
  const tipo = (blob.type || '').split(';')[0].trim().toLowerCase();
  return TIPOS_EXIBIVEIS.test(tipo) ? blob : new Blob([blob], { type: 'application/octet-stream' });
}

const TIPOS_EXIBIVEIS = /^(application\/pdf|image\/(png|jpe?g|gif|webp|bmp|heic|heif)|audio\/[\w.+-]+|video\/[\w.+-]+|text\/plain)$/;

export async function buscarBlobUrlProtegida(pdfUrlOuPath) {
  const blob = await buscarBlobArquivoProtegido(pdfUrlOuPath);
  if (!blob) return null;
  return URL.createObjectURL(blob);
}

export async function abrirArquivoProtegido(pdfUrlOuPath) {
  if (!pdfUrlOuPath) return;

  // Abre a aba ANTES do fetch (síncrono, na mesma pilha do clique) --
  // Safari/iOS bloqueia `window.open` chamado depois de um `await`, tratando
  // como pop-up não solicitado pelo usuário. Preenchemos essa aba com a
  // blob URL assim que o fetch terminar.
  const abaDestino = window.open('', '_blank');

  try {
    const blobUrl = await buscarBlobUrlProtegida(pdfUrlOuPath);

    if (abaDestino && !abaDestino.closed) {
      abaDestino.location.href = blobUrl;
    } else {
      // Pop-up bloqueado (usuário desabilitou, ou navegador antigo que não
      // segurou a referência) -- fallback: abre agora mesmo, ainda dentro
      // do fluxo do clique original.
      window.open(blobUrl, '_blank');
    }
    // Não revoga a blob URL aqui de propósito: a aba/visualizador de PDF
    // nativo do navegador pode continuar lendo o Blob por streaming
    // enquanto a aba estiver aberta. O navegador libera a memória sozinho
    // quando a aba fecha (ou, no pior caso, quando a aba principal recarrega).
  } catch (err) {
    if (abaDestino && !abaDestino.closed) abaDestino.close();
    throw err instanceof Error ? err : new Error('Não foi possível abrir o arquivo');
  }
}

export const api = {
  dashboard: {
    resumo: () => request('/dashboard/resumo'),
  },
  whatsapp: {
    // [2026-08] DOIS ZAPS: `slot` (1|2) volta a existir -- o backend já sabe
    // de quem é a sessão pelo token de autenticação, só falta dizer QUAL das
    // até 2 conexões desse usuário. Omitido, sempre vale slot 1 (comportamento
    // de antes, quando só existia 1 conexão por usuário).
    status: (slot) => request(`/whatsapp/status${slot ? `?slot=${slot}` : ''}`),
    statusAmbosSlots: () => request('/whatsapp/status-slots'),
    conectar: (slot) => request('/whatsapp/conectar', { method: 'POST', body: JSON.stringify({ slot }) }),
    desconectar: (slot) => request('/whatsapp/logout', { method: 'POST', body: JSON.stringify({ slot }) }),
  },
  // [2026-08] MULTI-TENANT: api.estrategia removida -- não existe mais
  // round-robin AUTOMÁTICO entre slots (cada operador escolhe manualmente
  // qual dos seus até 2 números usar em cada disparo, ver api.whatsapp acima).
  configuracoes: {
    disparo: () => request('/configuracoes/disparo'),
  },
  pix: {
    listar: (params) => request(`/pix/extracoes${qs(params)}`),
    // [2026-10] Limpeza em lote da lista do operador -- `preview` nunca apaga;
    // `executar` exige confirmacao:"APAGAR" (validado no backend também).
    limpar: {
      preview: (filtro) =>
        request('/pix/extracoes/limpar/preview', { method: 'POST', body: JSON.stringify(filtro) }),
      executar: (filtro, confirmacao) =>
        request('/pix/extracoes/limpar', { method: 'POST', body: JSON.stringify({ ...filtro, confirmacao }) }),
    },
    aplicarNoCliente: (id, clienteId) =>
      request(`/pix/extracoes/${id}/aplicar`, {
        method: 'POST',
        body: JSON.stringify({ cliente_id: clienteId }),
      }),
    exportar: (formato, params) =>
      download(
        `/pix/extracoes/exportar${qs({ ...(params || {}), formato })}`,
        `pix-extracoes.${formato}`,
      ),
    // [2026-08] "Opção 2" de extração -- roda no BACKEND, 1 PDF por
    // requisição (ver backend/src/services/extratorServidorPix.js pro
    // porquê disso ser seguro em RAM). Usada como alternativa quando o
    // navegador não dá conta (aparelho fraco, muitos arquivos, sem suporte
    // a Worker) -- o padrão continua sendo extrairDadosPixViaWorker no
    // navegador. Quem chama deve mandar 1 arquivo por vez e esperar a
    // resposta antes do próximo -- é o que garante "uma por vez" de ponta a
    // ponta (ver src/routes/pix.tsx).
    extrairNoServidor: (file, { arquivo, clienteId } = {}) => {
      const formData = new FormData();
      formData.append('pdf', file, file.name);
      if (arquivo || file.name) formData.append('arquivo', arquivo || file.name);
      if (clienteId) formData.append('clienteId', clienteId);
      return request('/pix/extracoes/extrair-servidor', { method: 'POST', body: formData });
    },
  },
  // Fluxo novo do extrator de PIX: o PDF NUNCA é enviado ao back-end pra
  // processamento. O navegador (ver src/lib/pixWorkerClient.ts) fatia o PDF
  // e manda cada página pro Cloudflare Worker de OCR; aqui só mandamos o
  // resultado já pronto (JSON puro) pro back-end persistir.
  boletos: {
    // `arquivo` é opcional (usado pra casar com um cliente pelo nome quando
    // `clienteId` não é informado). Retorna a extração salva (ver
    // backend/src/routes/boletos.routes.js).
    salvarPix: ({ pixCopiaCola, valor, vencimento, linhaDigitavel, arquivo, clienteId, codigo, nome, cpf, leituraMotivo }) =>
      request('/boletos/salvar-pix', {
        method: 'POST',
        body: JSON.stringify({ pixCopiaCola, valor, vencimento, linhaDigitavel, arquivo, clienteId, codigo, nome, cpf, leituraMotivo }),
      }),
    // Processa 1 PDF inteiramente no navegador (fatia + chama o Worker) e
    // devolve o resultado, sem persistir nada -- quem chama decide o que
    // fazer com o resultado (salvar via salvarPix, mostrar na tela, etc).
    extrairDoPdf: (file) => extrairDadosPixViaWorker(file, file.name),
  },
  faturas: {
    listar: (params) => request(`/faturas${qs(params)}`),
    exportar: (formato, params) =>
      download(`/faturas/exportar${qs({ ...(params || {}), formato })}`, `faturas.${formato}`),
    // [2026-08] "Upload de faturas avulsas, sem planilha" -- 1 PDF por
    // chamada. O back-end tenta casar pelo nome do arquivo com um cliente
    // já cadastrado (associado na hora); não achando, o PDF fica pendente
    // e a associação acontece sozinha quando o cliente certo for criado
    // depois (ver backend/src/lib/faturasPendentes.js).
    uploadAvulso: (file, dadosPixPrecalculado) => {
      const formData = new FormData();
      formData.append('pdf', file, file.name);
      if (dadosPixPrecalculado?.pixCopiaCola) formData.append('pixCode', dadosPixPrecalculado.pixCopiaCola);
      if (dadosPixPrecalculado?.valor) formData.append('valor', dadosPixPrecalculado.valor);
      if (dadosPixPrecalculado?.vencimento) formData.append('vencimento', dadosPixPrecalculado.vencimento);
      if (dadosPixPrecalculado?.linhaDigitavel) formData.append('linhaDigitavel', dadosPixPrecalculado.linhaDigitavel);
      return request('/faturas/avulsas', { method: 'POST', body: formData });
    },
    pendentes: {
      listar: () => request('/faturas/avulsas/pendentes'),
      associar: (id, clienteId) =>
        request(`/faturas/avulsas/pendentes/${id}/associar`, {
          method: 'POST',
          body: JSON.stringify({ cliente_id: clienteId }),
        }),
      remover: (id) => request(`/faturas/avulsas/pendentes/${id}`, { method: 'DELETE' }),
      // [2026-10] Apaga de uma vez todas as pendências (PDFs sem cliente) do operador.
      removerTodas: () => request('/faturas/avulsas/pendentes', { method: 'DELETE' }),
    },
  },
  // [2026-08] Ver CONTEXTO.md ("Safras (FPD/SPD) e histórico consolidado") e
  // README_CLAUDE_BACKEND.md seção 11. "Safra" não tem tabela própria de
  // dado operacional -- é uma visão sobre clientes agrupada por mês/ano de
  // data_prazo, mesmo espírito do objeto `faturas` acima.
  safras: {
    listar: () => request('/safras'),
    detalhe: (safra) => request(`/safras/${safra}`),
    consolidar: (safra) => request(`/safras/${safra}/consolidar`, { method: 'POST' }),
  },
  clientes: {
    listar: (params) => request(`/clientes${qs(params)}`),
    buscar: (id) => request(`/clientes/${id}`),
    criar: (payload) => request('/clientes', { method: 'POST', body: JSON.stringify(payload) }),
    atualizar: (id, payload) => request(`/clientes/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
    remover: (id) => request(`/clientes/${id}`, { method: 'DELETE' }),
    historico: (id) => request(`/clientes/${id}/historico`),
    uploadPdf: async (id, file, dadosPixPrecalculado) => {
      // Nunca sobe um PDF "cru": fatia + extrai via Cloudflare Worker (+
      // fallback local de QR) no navegador ANTES de mandar o arquivo pro
      // back-end (que só guarda o PDF no Storage e persiste o que já veio
      // pronto -- ver backend/src/routes/clientes.routes.js, POST /:id/pdf).
      // `dadosPixPrecalculado`: passe o resultado de extrairDadosPixViaWorker
      // se já rodou antes (ex: fluxo do Extrator de PIX, que já extraiu pra
      // decidir a qual cliente associar) -- evita rodar o Worker/scan de QR
      // de novo pro mesmo arquivo. Omitido, extrai aqui mesmo (comportamento
      // original, usado pela tela de Clientes).
      const dadosPix = dadosPixPrecalculado !== undefined
        ? dadosPixPrecalculado
        : await extrairDadosPixViaWorker(file, file.name);
      const formData = new FormData();
      formData.append('pdf', file);
      if (dadosPix?.pixCopiaCola) formData.append('pixCode', dadosPix.pixCopiaCola);
      if (dadosPix?.valor) formData.append('valor', dadosPix.valor);
      if (dadosPix?.vencimento) formData.append('vencimento', dadosPix.vencimento);
      if (dadosPix?.linhaDigitavel) formData.append('linhaDigitavel', dadosPix.linhaDigitavel);
      return request(`/clientes/${id}/pdf`, { method: 'POST', body: formData });
    },
    converterLista: (texto) => request('/clientes/converter-lista', { method: 'POST', body: JSON.stringify({ texto }) }),
    importarLista: (itens) => request('/clientes/importar-lista', { method: 'POST', body: JSON.stringify({ itens }), timeoutMs: TIMEOUT_UPLOAD_MS }),
    // Vincula outro cliente (outro número) como o MESMO cliente -- PDF/pix/
    // valor/vencimento passam a valer pros dois (ver backend/migration-15).
    vincular: (id, outroId) => request(`/clientes/${id}/vincular/${outroId}`, { method: 'POST' }),
    desvincular: (id) => request(`/clientes/${id}/vincular`, { method: 'DELETE' }),
    // Grava só o Pix (sem PDF novo) -- usado pela "rodar verificação".
    atualizarPix: (id, pixCode) => request(`/clientes/${id}/pix`, { method: 'PATCH', body: JSON.stringify({ pixCode }) }),
    // [2026-08] "Importar clientes PAGOS" -- cola uma lista de nomes (1 por
    // linha), o back-end casa cada um com um cliente já cadastrado e marca
    // todos com a tag "Pago" (criada automaticamente, já como "não
    // dispara" -- ver backend/src/routes/clientes.routes.js).
    importarPagos: (texto) => request('/clientes/importar-pagos', { method: 'POST', body: JSON.stringify({ texto }), timeoutMs: TIMEOUT_UPLOAD_MS }),
    // [2026-09] Mesma lista crua colada de sempre, só que pra IDENTIFICAR
    // quem já está cadastrado (sem aplicar tag nem cancelar nada) -- usado
    // pra montar um grupo de disparo a partir de uma lista (ver
    // routes/disparos.tsx, ColarListaDialog).
    // [2026-12] `cadastrarNovos`: quem foi colado e não está cadastrado é cadastrado na hora (Disparo -> Colar lista).
    identificarLista: (texto, { cadastrarNovos = false } = {}) =>
      request('/clientes/identificar-lista', { method: 'POST', body: JSON.stringify({ texto, cadastrar_novos: cadastrarNovos }), timeoutMs: TIMEOUT_UPLOAD_MS }),
    // [2026-12] Disparo -> Colar números: cada número vira um cliente (o que já existe é só localizado).
    resolverTelefones: (telefones) =>
      request('/clientes/resolver-telefones', { method: 'POST', body: JSON.stringify({ telefones }), timeoutMs: TIMEOUT_UPLOAD_MS }),
    // Confirma a promoção FPD -> SPD sugerida (ver sugestoes_spd acima) --
    // `dataPrazo` opcional sobrescreve a data sugerida (formato YYYY-MM-DD).
    promoverSpd: (id, dataPrazo) => request(`/clientes/${id}/promover-spd`, { method: 'POST', body: JSON.stringify({ data_prazo: dataPrazo || undefined }) }),
    // [CRÍTICO] Roda a verificação de VENCIMENTO (não confundir com prazo) em
    // massa, lendo o PDF já anexado de cada cliente -- ver
    // backend/src/services/verificacaoVencimentos.js. `apenasPendentes=true`
    // (padrão) só processa quem ainda não tem vencimento; job roda em
    // background no servidor, consultar progresso via `statusVerificarVencimentos`.
    verificarVencimentos: (apenasPendentes = true) =>
      request('/clientes/verificar-vencimentos', { method: 'POST', body: JSON.stringify({ apenas_pendentes: apenasPendentes }) }),
    statusVerificarVencimentos: () => request('/clientes/verificar-vencimentos/status'),
  },
  perfil: {
    // Também traz nome/avatar_url além do papel (operador|supervisor, que
    // decide se o menu "Supervisor" aparece -- ver AppShell/app-state.tsx).
    me: () => request('/perfil/me'),
    // `foto`: File novo (substitui a atual) | null (não mexe na foto) |
    // "remover" (apaga a foto atual). `nome`: string | undefined (undefined
    // = não mexe no nome).
    atualizar: ({ nome, foto } = {}) => {
      const formData = new FormData();
      if (nome !== undefined) formData.append('nome', nome);
      if (foto === 'remover') formData.append('remover_foto', 'true');
      else if (foto instanceof File) formData.append('foto', foto);
      return request('/perfil/me', { method: 'PUT', body: formData });
    },
  },
  // [2026-10] Botão "Atualizar Pix na planilha" (Google Sheets oficial) -- ver
  // backend/src/lib/planilhaIntegracao.js e integracoes/google-sheets/LEIAME.md.
  integracao: {
    atualizarPlanilha: () => request('/integracao/planilha/atualizar', { method: 'POST' }),
    statusPlanilha: () => request('/integracao/planilha/status'),
  },
  supervisor: {
    // Todas as rotas abaixo exigem role=supervisor no backend (ver
    // middleware/supervisor.js) -- 403 se chamadas por um operador comum.
    operadores: () => request('/supervisor/operadores'),
    clientes: (params) => request(`/supervisor/clientes${qs(params)}`),
    faturas: (params) => request(`/supervisor/faturas${qs(params)}`),
    disparos: (params) => request(`/supervisor/disparos${qs(params)}`),
    dashboard: () => request('/supervisor/dashboard'),
    // Lista enxuta (nome/telefone/pix/operador) de todo mundo com Pix já
    // cadastrado -- matéria-prima pro casamento por nome feito no navegador
    // (planilha de PIX e extrator pessoal, ver routes/supervisor.tsx).
    indicePix: () => request('/supervisor/indice-pix'),
    // Pix extraído por qualquer operador com "Código" (OS) lido -- planilha do supervisor.
    extracoesPix: () => request('/supervisor/extracoes-pix'),
  },
  // [2026-09] PAINEL DE EXCLUSÃO -- exclusão em massa por critério, só
  // supervisor (ver backend/src/routes/exclusao.routes.js). `preview` nunca
  // apaga nada; `executar` exige confirmacao:"APAGAR" (validado no backend
  // também, defesa em profundidade).
  exclusao: {
    resumo: () => request('/supervisor/exclusao/resumo'),
    preview: (criterio, filtro) =>
      request(`/supervisor/exclusao/${criterio}/preview`, { method: 'POST', body: JSON.stringify({ filtro }) }),
    executar: (criterio, filtro, confirmacao) =>
      request(`/supervisor/exclusao/${criterio}/executar`, {
        method: 'POST',
        body: JSON.stringify({ filtro, confirmacao }),
      }),
    // [2026-09] Sobe + tenta apagar um arquivo de teste descartável no bucket
    // de faturas, devolve o resultado cru de cada etapa -- isola se o
    // problema é upload, remoção, ou bucket/permissão (relatado: painel
    // dizia "apagado" mas os arquivos continuavam no Storage).
    diagnosticoStorage: () => request('/supervisor/exclusao/diagnostico-storage'),
  },
  importacao: {
    // [2026-09] O fluxo de "planilha + zip" (parse no navegador, fatiamento
    // do PDF + extração de Pix via Cloudflare Worker, upload em massa) foi
    // REMOVIDO -- ver CONTEXTO.md ("PDF sem planilha obrigatória"). Pedido
    // explícito do operador: o Worker tinha um limite de 1MB por página que
    // travava o casamento de PDF com cliente em boletos maiores, e ele já
    // não precisava desse fluxo (cadastra clientes colando a lista crua,
    // sem PDF nenhum, e sobe os PDFs depois soltos -- ver
    // api.faturas.uploadAvulso). Só sobra `baixarModelo`, que continua útil
    // como referência de colunas (usada também no botão da tela de Disparo).
    baixarModelo: () => download('/importacao/modelo', 'modelo-importacao.xlsx'),
  },
  chat: {
    listarConversas: (params) => request(`/chat/conversas${qs(params)}`),
    listarMensagens: (conversaId) => request(`/chat/conversas/${conversaId}/mensagens`),
    marcarLida: (conversaId) => request(`/chat/conversas/${conversaId}/marcar-lida`, { method: 'POST' }),
    apagar: (conversaId) => request(`/chat/conversas/${conversaId}`, { method: 'DELETE' }),
    enviar: (conversaId, { mensagem, anexo }) => {
      const formData = new FormData();
      if (mensagem) formData.append('mensagem', mensagem);
      if (anexo) formData.append('anexo', anexo);
      return request(`/chat/conversas/${conversaId}/mensagens`, { method: 'POST', body: formData });
    },
    enviarFatura: (conversaId, modo) =>
      request(`/chat/conversas/${conversaId}/enviar-fatura`, {
        method: 'POST',
        body: JSON.stringify({ modo }),
      }),
    // clienteId null desvincula -- ver backend/src/routes/chat.routes.js.
    vincularCliente: (conversaId, clienteId) =>
      request(`/chat/conversas/${conversaId}/vincular-cliente`, {
        method: 'POST',
        body: JSON.stringify({ cliente_id: clienteId }),
      }),
  },
  // [2026-09] Fila de trabalho + registro de tratativa de cobrança por
  // cliente (ver backend/src/routes/qualidade.routes.js,
  // backend/src/lib/statusOperador.js). Status registrado aqui é o mesmo
  // que a elegibilidade de disparo já respeitava por baixo dos panos desde
  // a migration-20 -- só não tinha tela nenhuma pra o operador registrar.
  qualidade: {
    status: () => request('/qualidade/status'),
    fila: (params) => request(`/qualidade/fila${qs(params)}`),
    resumo: () => request('/qualidade/resumo'),
    registrarTratativa: (clienteId, payload) =>
      request(`/qualidade/${clienteId}/tratativa`, { method: 'POST', body: JSON.stringify(payload) }),
    historico: (clienteId) => request(`/qualidade/${clienteId}/historico`),
  },
  // [2026-11] Aba Disparo / E-mail (Brevo) e status aceitos do EnnyChat -- ver CONTEXTO.md "Disparo / E-mail".
  disparoEmail: {
    config: () => request('/disparo-email/config'),
    salvarConfig: (payload) => request('/disparo-email/config', { method: 'PUT', body: JSON.stringify(payload) }),
    preview: (payload) => request('/disparo-email/preview', { method: 'POST', body: JSON.stringify(payload) }),
    faturas: (params) => request(`/disparo-email/faturas${qs(params)}`),
    criarLote: (payload) => request('/disparo-email/lotes', { method: 'POST', body: JSON.stringify(payload) }),
    lotes: () => request('/disparo-email/lotes'),
    lote: (id) => request(`/disparo-email/lotes/${id}`),
    cancelarLote: (id) => request(`/disparo-email/lotes/${id}/cancelar`, { method: 'POST' }),
    resumo: (dias) => request(`/disparo-email/resumo${qs({ dias })}`),
  },
  ennychat: {
    salvarStatusAceitos: (statusAceitos) =>
      request('/integracoes/ennychat/config', { method: 'PUT', body: JSON.stringify({ status_aceitos: statusAceitos }) }),
  },
  tags: {
    listar: () => request('/tags'),
    criar: (payload) => request('/tags', { method: 'POST', body: JSON.stringify(payload) }),
    atualizar: (id, payload) => request(`/tags/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
    remover: (id) => request(`/tags/${id}`, { method: 'DELETE' }),
    atribuir: (tagId, clienteId) => request(`/tags/${tagId}/clientes/${clienteId}`, { method: 'POST' }),
    remover_do_cliente: (tagId, clienteId) => request(`/tags/${tagId}/clientes/${clienteId}`, { method: 'DELETE' }),
  },
  // [2026-09] ATIVAÇÃO CHIP: campanha separada da de cobrança (ver
  // backend/CONTEXTO.md e backend/src/routes/ativacaoChip.routes.js). Os
  // clientes de chip são as MESMAS tabelas/rotas de sempre (api.clientes,
  // api.envios, api.chat), só passando `campanha: 'chip_ativacao'` --
  // reaproveita todo o CRUD/disparo/chat já existente. Este namespace cobre
  // só o que é exclusivo de chip: importar a planilha própria e o
  // status/tratativa dessa campanha.
  ativacaoChip: {
    importar: (file) => {
      const formData = new FormData();
      formData.append('planilha', file);
      return request('/ativacao-chip/importar', { method: 'POST', body: formData });
    },
    status: () => request('/ativacao-chip/status'),
    registrarStatus: (clienteId, payload) =>
      request(`/ativacao-chip/clientes/${clienteId}/status`, { method: 'POST', body: JSON.stringify(payload) }),
    historico: (clienteId) => request(`/ativacao-chip/clientes/${clienteId}/historico`),
  },
  respostasRapidas: {
    listar: () => request('/respostas-rapidas'),
    criar: (payload) => request('/respostas-rapidas', { method: 'POST', body: JSON.stringify(payload) }),
    atualizar: (id, payload) => request(`/respostas-rapidas/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
    remover: (id) => request(`/respostas-rapidas/${id}`, { method: 'DELETE' }),
  },
  envios: {
    criar: (payload) => request('/envios', { method: 'POST', body: JSON.stringify(payload) }),
    // [2026-09] Sobe a FOTO que vai anexada em todas as mensagens do lote
    // (ver migration-26-disparo-foto.sql) -- upload acontece ANTES de criar
    // o envio (a tela monta o lote localmente primeiro); o path devolvido
    // aqui é o que `criar()` acima manda em `foto_path` na hora de fato
    // criar o lote.
    enviarFoto: (arquivo) => {
      const formData = new FormData();
      formData.append('foto', arquivo);
      return request('/envios/anexo-foto', { method: 'POST', body: formData });
    },
    disparar: (id) => request(`/envios/${id}/disparar`, { method: 'POST' }),
    pausar: (id) => request(`/envios/${id}/pausar`, { method: 'POST' }),
    cancelar: (id) => request(`/envios/${id}/cancelar`, { method: 'POST' }),
    ativo: () => request('/envios/ativo'),
    reenviarErros: (id) => request(`/envios/${id}/reenviar-erros`, { method: 'POST' }),
    agendar: (id, agendado_para) => request(`/envios/${id}/agendar`, { method: 'PATCH', body: JSON.stringify({ agendado_para }) }),
    buscar: (id) => request(`/envios/${id}`),
    listar: (params) => request(`/envios${qs(params)}`),
    itens: (id, params) => request(`/envios/${id}/itens${qs(params)}`),
    progresso: (id) => request(`/envios/${id}/progresso`),
    exportar: (formato, params) =>
      download(`/envios/exportar${qs({ ...(params || {}), formato })}`, `historico.${formato}`),
    teste: (payload) => request('/envios/teste', { method: 'POST', body: JSON.stringify(payload) }),

  },
};

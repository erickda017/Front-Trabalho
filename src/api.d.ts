declare module "@/api" {
  import type {
    Campanha,
    Cliente,
    ConfigDisparo,
    Conversa,
    CriterioExclusao,
    DashboardResumo,
    EnvioItem,
    EnvioResumo,
    EnvioStatus,
    FiltroExclusao,
    ItemResumoExclusao,
    Mensagem,
    PixExtracao,
    ModoLimpezaPix,
    PixExtracaoStatus,
    PreviewExclusao,
    ResumoQualidade,
    SafraResumo,
    StatusChip,
    StatusChipInfo,
    StatusOperador,
    StatusOperadorInfo,
    Tag,
    TipoFatura,
    Tratativa,
    WhatsappConexao,
  } from "@/lib/types";
  import type { DadosPix } from "@/lib/pixWorkerClient";
  import type { ItemLoteEmail, LinhaFaturaEmail, PainelEmail, ResumoEnviosEmail, ResumoLoteEmail } from "@/lib/emailTipos";

  type Envio = {
    id: string;
    status: EnvioStatus;
    agendado_para: string | null;
    retomar_em: string | null;
    template_mensagem: string;
    janela_ms?: number | null | undefined;
    enviar_pix?: boolean | undefined;
    /** [2026-09] Foto anexada ao lote inteiro (ver migration-26-disparo-foto.sql) --
     *  path do proxy de arquivos (bucket chat-midia), null quando o lote não tem foto. */
    foto_url?: string | null | undefined;
    foto_nome?: string | null | undefined;
    itens: EnvioItem[];
  };

  /** [2026-09] Um cliente que ficou de fora de um lote de disparo por não
   *  ser elegível ainda (sem PDF/PIX cadastrado, ou bloqueado por tag/status)
   *  -- ver `ignorados_sem_pdf_detalhe`/`ignorados_por_tag_detalhe` em
   *  `envios.criar()` abaixo e `resolverClienteIds` no backend. */
  type ClienteIgnoradoDisparo = {
    id: string;
    nome: string;
    telefone: string;
    motivo: "sem_pdf" | "sem_pix" | "tag_ou_status";
  };

  type SugestaoSpd = {
    cliente_id: string;
    cliente_nome: string;
    tipo_fatura_atual: "FPD";
    data_prazo_atual: string;
    sugestao: { tipo_fatura: "SPD"; data_prazo: string };
  };

  type EnvioProgresso = {
    total: number;
    enviados: number;
    entregues: number;
    lidos: number;
    falhas: number;
    numeros_invalidos: number;
    pendentes: number;
    cancelados: number;
    status: EnvioStatus;
    ultimo_envio_em: string | null;
  };

  type Fatura = {
    id: string;
    cliente_id: string;
    cliente_nome: string;
    telefone: string;
    valor: string | null;
    vencimento: string | null;
    pdf_url: string | null;
    pix_code: string | null;
    ultimo_envio_em: string | null;
    ultimo_envio_status: string | null;
  };

  // Resumo de operador anexado às respostas de api.supervisor.* (ver
  // backend/src/routes/supervisor.routes.js, mapaOperadores()).
  type OperadorResumo = { id: string; email: string; nome: string };

  // GET /supervisor/operadores -- perfil + resumo de carteira de cada operador.
  type OperadorComCarteira = {
    id: string;
    email: string;
    nome: string | null;
    role: string;
    created_at: string;
    total_clientes: number;
    total_com_pix: number;
    disparos_em_andamento: number;
    disparos_concluidos: number;
  };

  // Item devolvido por /clientes/converter-lista e aceito por /clientes/importar-lista
  // -- ver backend/src/lib/parseListaClientes.js e CONTEXTO.md ("Safras").
  type ItemConvertido = {
    nome: string;
    numero: string;
    valor: number | null;
    arquivo: string;
    tipo_fatura?: "FPD" | "SPD" | null;
    data_prazo?: string | null;
    numero_contrato?: string | null;
    data_contrato?: string | null;
  };

  type StatusVerificacaoVencimentos = {
    rodando: boolean;
    total: number;
    processados: number;
    encontrados: number;
    nao_encontrados: number;
    erros: { cliente_id: string; cliente_nome: string; erro: string }[];
    iniciado_em: string | null;
    concluido_em: string | null;
  };

  export const api: {
    dashboard: {
      resumo: () => Promise<DashboardResumo>;
    };
    // [2026-08] MULTI-TENANT: 1 conexão por usuário logado -- sem parâmetro
    // de slot, o backend já sabe de quem é a sessão pelo token de autenticação.
    whatsapp: {
      status: (slot?: 1 | 2 | undefined) => Promise<WhatsappConexao>;
      statusAmbosSlots: () => Promise<{ 1: WhatsappConexao; 2: WhatsappConexao }>;
      conectar: (slot?: 1 | 2 | undefined) => Promise<WhatsappConexao>;
      desconectar: (slot?: 1 | 2 | undefined) => Promise<WhatsappConexao>;
    };
    configuracoes: {
      disparo: () => Promise<ConfigDisparo>;
    };
    perfil: {
      // [2026-08] Nome + foto agora vêm do banco (perfis.nome/avatar_path,
      // ver migration-21-perfil-avatar.sql), não mais do localStorage.
      // `role` (operador|supervisor) decide se o menu "Supervisor" aparece.
      me: () => Promise<{ id: string; email: string; role: string; nome: string | null; avatar_url: string | null }>;
      atualizar: (payload?: {
        nome?: string | undefined;
        foto?: File | "remover" | null | undefined;
      }) => Promise<{ id: string; email: string; role: string; nome: string | null; avatar_url: string | null }>;
    };
    // [2026-08] tipos faltando pra api.boletos (existe em runtime desde antes,
    // só não estava declarado aqui -- tsc acusava "Property 'boletos' does not exist").
    boletos: {
      salvarPix: (payload: {
        pixCopiaCola: string;
        valor?: string | number | null | undefined;
        vencimento?: string | null | undefined;
        linhaDigitavel?: string | null | undefined;
        arquivo?: string | undefined;
        clienteId?: string | undefined;
        codigo?: string | null | undefined;
        nome?: string | null | undefined;
        cpf?: string | null | undefined;
        leituraMotivo?: string | null | undefined;
      }) => Promise<PixExtracao>;
      extrairDoPdf: (file: File) => Promise<DadosPix | null>;
    };
    pix: {
      listar: (params?: {
        busca?: string | undefined;
        status?: PixExtracaoStatus | "todos" | undefined;
        per_page?: number | undefined;
      } | undefined) => Promise<PixExtracao[]>;
      limpar: {
        preview: (filtro: { modo: ModoLimpezaPix; antes_de?: string | undefined }) => Promise<PreviewExclusao>;
        executar: (
          filtro: { modo: ModoLimpezaPix; antes_de?: string | undefined },
          confirmacao: string,
        ) => Promise<{ apagadas: number }>;
      };
      aplicarNoCliente: (id: string, clienteId: string) => Promise<{ ok: boolean }>;
      exportar: (
        formato: "csv" | "xlsx",
        params?: { busca?: string | undefined; status?: PixExtracaoStatus | "todos" | undefined } | undefined,
      ) => Promise<void>;
      // [2026-08] "Opção 2" de extração -- roda no backend, 1 PDF por
      // requisição (ver backend/src/routes/pix.routes.js, POST
      // /extrair-servidor). `arquivo`/`clienteId` são opcionais (nome
      // exibido/cliente pra tentar casar automaticamente).
      extrairNoServidor: (
        file: File,
        opcoes?: { arquivo?: string | undefined; clienteId?: string | undefined } | undefined,
      ) => Promise<
        | { encontrado: false; arquivo: string }
        | (PixExtracao & { origem: string | null; encontrado: true; pagina: number })
      >;
    };
    faturas: {
      listar: (params?: { busca?: string | undefined; filtro?: string | undefined } | undefined) => Promise<Fatura[]>;
      exportar: (formato: "csv" | "xlsx", params?: { busca?: string | undefined; filtro?: string | undefined } | undefined) => Promise<void>;
      uploadAvulso: (file: File, dadosPixPrecalculado?: DadosPix | null) => Promise<{ associado: boolean; cliente_nome?: string }>;
      pendentes: {
        listar: () => Promise<
          { id: string; arquivo: string; pdf_url: string; pix_code: string | null; valor: string | null; vencimento: string | null; criado_em: string }[]
        >;
        associar: (id: string, clienteId: string) => Promise<unknown>;
        remover: (id: string) => Promise<{ ok: boolean }>;
        removerTodas: () => Promise<{ removidas: number; falharam: number }>;
      };
    };
    clientes: {
      /** [2026-09] Paginado -- devolve só a página pedida + `total` da carteira
       *  inteira (mesmo padrão de GET /supervisor/faturas). Pra carregar TODOS
       *  os clientes (o caso comum no app, que filtra em memória), use
       *  `listarTodosClientes` de `@/lib/clientesPaginados`, que pagina por
       *  baixo dos panos até trazer tudo -- chamar isto direto sem paginar
       *  trunca em silêncio acima do limite padrão do backend (1000). */
      listar: (params?: {
        busca?: string | undefined;
        filtro?: string | undefined;
        tag?: string | undefined;
        com_pix?: boolean | undefined;
        sem_pix?: boolean | undefined;
        com_pdf?: boolean | undefined;
        sem_pdf?: boolean | undefined;
        recebeu_disparo?: boolean | undefined;
        safra?: string | undefined;
        tipo_fatura?: TipoFatura | undefined;
        /** [2026-09] Filtro por DATA DE CADASTRO ("YYYY-MM-DD", igual ao
         *  `<input type="date">"), comparado contra `clientes.created_at`
         *  (dia inteiro no fuso do Brasil) -- ver backend/src/routes/clientes.routes.js. */
        cadastrado_de?: string | undefined;
        cadastrado_ate?: string | undefined;
        /** [2026-09] ATIVAÇÃO CHIP -- default 'cobranca' quando omitido. */
        campanha?: Campanha | undefined;
        page?: number | undefined;
        per_page?: number | undefined;
      } | undefined) => Promise<{ itens: Cliente[]; total: number }>;
      buscar: (id: string) => Promise<Cliente>;
      criar: (payload: {
        nome: string;
        telefone: string;
        valor?: string | undefined;
        vencimento?: string | undefined;
        campanha?: Campanha | undefined;
      } | undefined) => Promise<Cliente>;
      atualizar: (id: string, payload: Record<string, unknown>) => Promise<Cliente>;
      remover: (id: string) => Promise<{ ok: boolean }>;
      // Vincula outro cliente (outro número) como o MESMO cliente -- PDF/pix/
      // valor/vencimento passam a valer pros dois (ver backend/migration-15).
      vincular: (id: string, outroId: string) => Promise<Cliente>;
      // Desvincula este cliente do grupo (volta a ser um número independente).
      desvincular: (id: string) => Promise<{ ok: boolean }>;
      // Grava só o Pix (sem PDF novo) -- usado pela "rodar verificação".
      atualizarPix: (id: string, pixCode: string) => Promise<Cliente>;
      historico: (id: string) => Promise<
        {
          id: string;
          criado_em: string;
          mensagem: string | null;
          status: string;
          status_entrega: string | null;
          erro: string | null;
        }[]
      >;
      uploadPdf: (id: string, file: File, dadosPixPrecalculado?: DadosPix | null) => Promise<Cliente>;
      converterLista: (texto: string) => Promise<{ itens: ItemConvertido[]; avisos: string[]; total: number }>;
      importarLista: (itens: ItemConvertido[]) => Promise<{
        criados: number;
        ja_existiam: number;
        ja_existiam_amostra: { nome: string; motivo: string }[];
        erros: unknown[];
        total: number;
        /** [2026-12] Um por linha enviada, na mesma ordem: id do cliente (novo OU já cadastrado); null se a linha falhou. */
        clientes: { telefone: string | null; cliente_id: string | null; criado: boolean }[];
      }>;
      importarPagos: (texto: string) => Promise<{
        tag: { id: string; nome: string; cor: string; permite_disparo: boolean };
        total_colados: number;
        encontrados: { nome_colado: string; cliente_id: string; cliente_nome: string }[];
        nao_encontrados: string[];
        /** [2026-09] Nome colado bate com 2+ clientes cadastrados e não havia
         *  contrato no texto pra desempatar -- o sistema não adivinha (evita
         *  marcar o cliente errado como pago). Cole o bloco com o número do
         *  contrato pra resolver (ver backend, lib/nomeMatch.js). */
        ambiguos: { nome_colado: string; candidatos: number }[];
        sugestoes_spd: SugestaoSpd[];
      }>;
      resolverTelefones: (telefones: string[]) => Promise<{
        itens: { cliente_id: string; telefone: string; nome: string; criado: boolean }[];
        criados: number;
        existentes: number;
        invalidos: string[];
        total_invalidos: number;
        repetidos: number;
        erros: { telefone: string | null; erro: string }[];
      }>;
      identificarLista: (texto: string, opcoes?: { cadastrarNovos?: boolean }) => Promise<{
        total_colados: number;
        encontrados: {
          nome_colado: string;
          cliente_id: string;
          cliente_nome: string;
          cliente_telefone: string | null;
          /** [2026-09] Nome bateu com 2+ clientes cadastrados -- diferente de
           *  /importar-pagos, aqui TODOS os candidatos entram em `encontrados`
           *  (pedido explícito: errar o alvo de uma msg de cobrança é barato
           *  perto de marcar o cliente errado como pago). Este campo só marca
           *  quais entradas vieram desse jeito, pra UI poder avisar. */
          ambiguo?: boolean;
          /** [2026-12] Não estava cadastrado: foi cadastrado agora (`cadastrarNovos`). */
          novo?: boolean;
        }[];
        nao_encontrados: string[];
        /** [2026-12] Quantos clientes novos foram cadastrados a partir da lista colada. */
        cadastrados?: number;
        erros_cadastro?: { nome: string; erro: string }[];
        /** Resumo informativo de quais nomes bateram com 2+ cadastros -- os
         *  candidatos já estão todos em `encontrados` (ver `ambiguo` acima),
         *  isto aqui não é mais uma exclusão. */
        ambiguos: { nome_colado: string; candidatos: number }[];
      }>;
      promoverSpd: (id: string, dataPrazo?: string | undefined) => Promise<Cliente>;
      verificarVencimentos: (apenasPendentes?: boolean) => Promise<StatusVerificacaoVencimentos>;
      statusVerificarVencimentos: () => Promise<StatusVerificacaoVencimentos>;
    };
    // [2026-08] Ver CONTEXTO.md ("Safras (FPD/SPD) e histórico consolidado")
    // e README_CLAUDE_BACKEND.md seção 11.
    safras: {
      listar: () => Promise<SafraResumo[]>;
      detalhe: (safra: string) => Promise<SafraResumo>;
      consolidar: (safra: string) => Promise<unknown>;
    };
    // [2026-08] SUPERVISOR: todas as rotas abaixo exigem role=supervisor no
    // backend (ver middleware/supervisor.js) -- 403 se chamadas por um
    // operador comum (ver routes/supervisor.tsx).
    integracao: {
      atualizarPlanilha: () => Promise<{ tarefa: import("@/components/shared/ResumoPlanilhaPix").TarefaPlanilha; jaEmAndamento: boolean }>;
      statusPlanilha: () => Promise<{ tarefa: import("@/components/shared/ResumoPlanilhaPix").TarefaPlanilha | null }>;
    };
    supervisor: {
      operadores: () => Promise<OperadorComCarteira[]>;
      // [2026-08] Passou a paginar de verdade (perPageDefault:1000 cortava em
      // silêncio numa carteira grande, sem o front saber) -- resposta agora é
      // {itens,total} em vez de um array cru.
      clientes: (params?: {
        busca?: string | undefined;
        operador_id?: string | undefined;
        com_pix?: string | undefined;
        sem_pix?: string | undefined;
        com_pdf?: string | undefined;
        sem_pdf?: string | undefined;
        page?: number | undefined;
        per_page?: number | undefined;
      } | undefined) => Promise<{
        itens: (Omit<Cliente, "tags"> & { tags: { id: string; nome: string; cor: string }[]; operador: OperadorResumo | null })[];
        total: number;
      }>;
      faturas: (params?: {
        busca?: string | undefined;
        operador_id?: string | undefined;
        com_pdf?: string | undefined;
        sem_pdf?: string | undefined;
        page?: number | undefined;
        per_page?: number | undefined;
      } | undefined) => Promise<{
        itens: {
          cliente_id: string;
          cliente_nome: string;
          telefone: string;
          valor: string | null;
          vencimento: string | null;
          pdf_path: string | null;
          pdf_url: string | null;
          pix_code: string | null;
          usuario_id: string;
          operador: OperadorResumo | null;
        }[];
        total: number;
      }>;
      disparos: (params?: {
        status?: string | undefined;
        operador_id?: string | undefined;
      } | undefined) => Promise<{
        id: string;
        criado_em: string;
        lote: string | null;
        status: EnvioStatus;
        template_mensagem: string;
        operador: OperadorResumo | null;
        total: number;
        enviados: number;
        entregues: number;
        lidos: number;
        falhas: number;
        pendentes: number;
        cancelados: number;
      }[]>;
      dashboard: () => Promise<{
        totais: {
          operadores: number;
          clientes: number;
          com_pix: number;
          disparos_em_andamento: number;
          disparos_concluidos: number;
          enviados: number;
          falhas: number;
          pendentes: number;
          valor_medio: number;
          valor_total: number;
          faturas_com_valor: number;
        };
        serie_disparos_7dias: { data: string; total: number }[];
        por_operador: {
          operador: OperadorResumo;
          total_clientes: number;
          com_pdf: number;
          com_pix: number;
          disparos_em_andamento: number;
          disparos_concluidos: number;
          enviados: number;
          entregues: number;
          lidos: number;
          falhas: number;
        }[];
      }>;
      // Lista enxuta (nome/telefone/pix/operador) de todo mundo com Pix já
      // cadastrado -- matéria-prima pro casamento por nome feito no navegador
      // (planilha de PIX e extrator pessoal, ver routes/supervisor.tsx).
      indicePix: () => Promise<{
        id: string;
        nome: string;
        telefone: string;
        pix_code: string;
        usuario_id: string;
        operador: OperadorResumo | null;
      }[]>;
      extracoesPix: () => Promise<(import("@/lib/casarPlanilhaPix").ExtracaoPix & { criado_em: string })[]>;
    };
    // [2026-09] PAINEL DE EXCLUSÃO -- exclusão em massa por critério, só
    // supervisor. `preview` nunca apaga nada; `executar` exige
    // confirmacao:"APAGAR" (validado no backend também).
    exclusao: {
      resumo: () => Promise<{ itens: ItemResumoExclusao[] }>;
      preview: (criterio: CriterioExclusao, filtro: FiltroExclusao) => Promise<PreviewExclusao>;
      executar: (criterio: CriterioExclusao, filtro: FiltroExclusao, confirmacao: string) => Promise<{ apagados: number }>;
      diagnosticoStorage: () => Promise<{
        bucket: string;
        caminho: string;
        upload: { ok: boolean; erro?: string };
        remocao?: { ok: boolean; erro?: string; confirmados?: string[] };
        confirmacao_via_list?: { ainda_existe?: boolean; erro?: string };
      }>;
    };
    importacao: {
      baixarModelo: () => Promise<void>;
    };
    chat: {
      listarConversas: (params?: { page?: number; per_page?: number; campanha?: Campanha }) => Promise<{ itens: Conversa[]; total: number }>;
      listarMensagens: (conversaId: string) => Promise<Mensagem[]>;
      marcarLida: (conversaId: string) => Promise<Conversa>;
      apagar: (conversaId: string) => Promise<{ ok: boolean }>;
      enviar: (conversaId: string, args: { mensagem?: string | undefined; anexo?: File | undefined }) => Promise<Mensagem>;
      enviarFatura: (
        conversaId: string,
        modo: "pdf" | "pix" | "pdf_pix",
      ) => Promise<{ fatura: Mensagem | null; pix: Mensagem | null }>;
      vincularCliente: (conversaId: string, clienteId: string | null) => Promise<Conversa>;
    };
    qualidade: {
      status: () => Promise<StatusOperadorInfo[]>;
      fila: (params?: { busca?: string | undefined; status?: StatusOperador | undefined; page?: number | undefined; per_page?: number | undefined } | undefined) => Promise<{ itens: Cliente[]; total: number }>;
      resumo: () => Promise<ResumoQualidade>;
      registrarTratativa: (clienteId: string, payload: { status: StatusOperador; observacao?: string | undefined }) => Promise<Tratativa>;
      historico: (clienteId: string) => Promise<Tratativa[]>;
    };
    disparoEmail: {
      config: () => Promise<PainelEmail>;
      salvarConfig: (payload: { nome_empresa: string }) => Promise<{ nome_empresa: string }>;
      preview: (payload: { nome_empresa?: string | undefined }) => Promise<{ html: string }>;
      faturas: (params?: {
        busca?: string | undefined;
        filtro?: "elegiveis" | "pendencias" | "todas" | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
      } | undefined) => Promise<{ total: number; total_elegiveis: number; itens: LinhaFaturaEmail[] }>;
      criarLote: (
        payload:
          | { modo: "todos"; busca?: string | undefined }
          | { modo: "ids"; ids: string[]; reenvio?: boolean | undefined },
      ) => Promise<{ lote_id: string; total: number; truncado: boolean; total_filtrado: number }>;
      lotes: () => Promise<{ itens: ResumoLoteEmail[] }>;
      lote: (id: string) => Promise<{ lote: ResumoLoteEmail; itens: ItemLoteEmail[] }>;
      cancelarLote: (id: string) => Promise<{ ok: boolean }>;
      resumo: (dias?: number | undefined) => Promise<ResumoEnviosEmail>;
    };
    ennychat: {
      salvarStatusAceitos: (statusAceitos: string[]) => Promise<{
        status_aceitos: string[];
        catalogo: { codigo: string; rotulo: string }[];
      }>;
    };
    tags: {
      listar: () => Promise<Tag[]>;
      // `permite_disparo: false` marca a tag como "tira do disparo" (ex.:
      // Pago, Cancelado) -- ver migration-14. Omitido, o backend grava true.
      criar: (payload: { nome: string; cor?: string | undefined; permite_disparo?: boolean | undefined } | undefined) => Promise<Tag>;
      atualizar: (
        id: string,
        payload: { nome?: string | undefined; cor?: string | undefined; permite_disparo?: boolean | undefined } | undefined,
      ) => Promise<Tag>;
      remover: (id: string) => Promise<{ ok: boolean }>;
      atribuir: (tagId: string, clienteId: string) => Promise<{ ok: boolean }>;
      remover_do_cliente: (tagId: string, clienteId: string) => Promise<{ ok: boolean }>;
    };
    // [2026-09] ATIVAÇÃO CHIP -- ver src/api.js pro porquê deste namespace ser
    // enxuto (CRUD/disparo/chat de clientes de chip reaproveitam
    // api.clientes/api.envios/api.chat com campanha: 'chip_ativacao').
    ativacaoChip: {
      importar: (file: File) => Promise<{
        criados: number;
        clienteIds: string[];
        erros: { erro: string; [chave: string]: unknown }[];
        total: number;
      }>;
      status: () => Promise<StatusChipInfo[]>;
      registrarStatus: (
        clienteId: string,
        payload: { status: StatusChip; observacao?: string | undefined },
      ) => Promise<Tratativa>;
      historico: (clienteId: string) => Promise<Tratativa[]>;
    };
    respostasRapidas: {
      listar: () => Promise<{ id: string; atalho: string; texto: string }[]>;
      criar: (payload: { atalho: string; texto: string }) => Promise<{ id: string; atalho: string; texto: string }>;
      atualizar: (
        id: string,
        payload: { atalho?: string | undefined; texto?: string | undefined } | undefined,
      ) => Promise<{ id: string; atalho: string; texto: string }>;
      remover: (id: string) => Promise<{ ok: boolean }>;
    };
    envios: {
      criar: (payload: {
        cliente_ids: string[];
        mensagem: string;
        /** Até 5 variações do texto -- o backend sorteia uma pra cada mensagem enviada. */
        mensagens?: string[] | undefined;
        janela_ms?: number | undefined;
        agendado_para?: string | undefined;
        /** true = lote "só PIX" -- nunca anexa PDF, manda o código PIX como
         *  texto; a elegibilidade passa a exigir pix_code em vez de pdf_path
         *  (ver backend/src/routes/envios.routes.js, resolverClienteIds). */
        enviar_pix?: boolean | undefined;
        /** [2026-09] true = lote "livre" -- não exige PDF nem PIX cadastrado
         *  pra elegibilidade; manda só a mensagem de texto (anexa o PDF do
         *  cliente que por acaso tiver um, igual ao modo padrão). Ignorado
         *  se `enviar_pix` também vier true. */
        livre?: boolean | undefined;
        /** [2026-09] ATIVAÇÃO CHIP -- default 'cobranca' quando omitido.
         *  Lote de chip nunca exige PDF/Pix (não existem nessa campanha). */
        campanha?: Campanha | undefined;
        /** [2026-09] path devolvido por `enviarFoto()` abaixo -- anexa essa
         *  foto em TODAS as mensagens do lote (tem prioridade sobre o PDF
         *  de cada cliente). Essencial pra Ativação Chip. */
        foto_path?: string | undefined;
        foto_mimetype?: string | undefined;
        foto_nome?: string | undefined;
        /** [2026-10] "Colar números": lote só com telefones, SEM cliente
         *  cadastrado (cliente_ids/tag_ids ignorados quando presente). */
        telefones?: string[] | undefined;
      }) => Promise<
        Envio & {
          /** Só no lote de números colados. */
          ignorados_invalidos?: number;
          ignorados_invalidos_detalhe?: string[];
          ignorados_repetidos?: number;
          ignorados_sem_pdf: number;
          /** [2026-09] Quem exatamente ficou de fora por falta de PDF/PIX --
           *  antes só vinha a contagem; a UI usa isto pra listar por nome,
           *  não só um número solto (ver EtapaDestinatarios em disparos.tsx). */
          ignorados_sem_pdf_detalhe: ClienteIgnoradoDisparo[];
          ignorados_por_tag: number;
          ignorados_por_tag_detalhe: ClienteIgnoradoDisparo[];
        }
      >;
      /** [2026-09] Sobe a foto do lote (ver migration-26-disparo-foto.sql) --
       *  chamar ANTES de `criar()`, e passar o `foto_path` devolvido aqui
       *  pro payload de `criar()`. */
      enviarFoto: (arquivo: File) => Promise<{
        foto_path: string;
        foto_mimetype: string;
        foto_nome: string;
        foto_url: string;
      }>;
      disparar: (id: string) => Promise<{ ok: boolean; mensagem: string }>;
      pausar: (id: string) => Promise<{ ok: boolean; status: string }>;
      cancelar: (id: string) => Promise<{ ok: boolean; status: string }>;
      ativo: () => Promise<{ id: string | null; status: EnvioStatus | null }>;
      reenviarErros: (id: string) => Promise<{ ok: boolean; mensagem: string }>;
      agendar: (id: string, agendado_para: string) => Promise<Envio>;
      buscar: (id: string) => Promise<Envio>;
      listar: (params?: {
        de?: string | undefined;
        ate?: string | undefined;
        status?: EnvioStatus | "todos" | undefined;
        busca?: string | undefined;
        campanha?: Campanha | undefined;
      } | undefined) => Promise<EnvioResumo[]>;
      itens: (id: string, params?: { filtro?: string | undefined; busca?: string | undefined } | undefined) => Promise<EnvioItem[]>;
      progresso: (id: string) => Promise<EnvioProgresso>;
      exportar: (
        formato: "csv" | "xlsx",
        params?: { de?: string | undefined; ate?: string | undefined; status?: string | undefined; busca?: string | undefined } | undefined,
      ) => Promise<void>;
      teste: (payload: {
        telefone?: string | undefined;
        cliente_id?: string | undefined;
        template_mensagem?: string | undefined;
        com_pdf?: boolean | undefined;
      }) => Promise<{
        ok: boolean;
        telefone?: string | undefined;
        com_pdf?: boolean | undefined;
        mensagem?: string | undefined;
        messageId?: string | null | undefined;
        error?: string | undefined;
      }>;
    };
  };

  // [2026-08] PROXY DE ARQUIVOS: `pdf_url`/`anexo_url` são paths relativos
  // deste backend (não mais links diretos pro Supabase Storage) -- exigem
  // `Authorization: Bearer <token>`, então precisam passar por `fetch` (não
  // dá pra usar num `<a href>`/`<img src>` cru). Ver comentário grande no
  // topo de src/api.js pro porquê e o resto do contexto.

  /** Abre o arquivo (PDF) numa nova aba, autenticado. `pdfUrlOuPath` nulo/
   *  undefined é ignorado silenciosamente (mesmo padrão de "sem PDF ainda"). */
  export function abrirArquivoProtegido(pdfUrlOuPath: string | null | undefined): Promise<void>;

  /** Busca o arquivo autenticado e devolve uma blob URL local pronta pra usar
   *  em `src`/`href`. Devolve `null` se `pdfUrlOuPath` for nulo/undefined. */
  export function buscarBlobUrlProtegida(pdfUrlOuPath: string | null | undefined): Promise<string | null>;

  /** Busca o arquivo autenticado e devolve o `Blob` cru -- pra quem vai
   *  PROCESSAR o conteúdo (ex.: reler o QR do Pix) em vez de exibir/baixar.
   *  Devolve `null` se `pdfUrlOuPath` for nulo/undefined. */
  export function buscarBlobArquivoProtegido(pdfUrlOuPath: string): Promise<Blob>;
  export function buscarBlobArquivoProtegido(pdfUrlOuPath: string | null | undefined): Promise<Blob | null>;
}

declare module "@/supabaseClient" {
  import type { SupabaseClient } from "@supabase/supabase-js";
  export const supabase: SupabaseClient;
  export const isSupabaseConfigured: boolean;
}

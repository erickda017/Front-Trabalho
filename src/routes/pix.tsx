import { createFileRoute } from "@tanstack/react-router";
import { Check, Copy, FileText, KeyRound, Link2, RefreshCcw, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/shared/EmptyState";
import { SectionCard } from "@/components/shared/SectionCard";
import { BotaoAtualizarPlanilhaPix } from "@/components/shared/ResumoPlanilhaPix";
import { StatusPill } from "@/components/shared/StatusPill";
import {
  Aviso,
  Botao,
  Busca,
  Campo,
  LinhasEsqueleto,
  Paginacao,
  Seletor,
  TabelaWrap,
} from "@/components/shared/Controls";
import { LimparExtracoesPix } from "@/components/shared/LimparExtracoesPix";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { api, buscarBlobArquivoProtegido } from "@/api";
import { listarTodosClientes } from "@/lib/clientesPaginados";
import { aquecerOcr, extrairDadosPixCompleto } from "@/lib/pixWorkerClient";
import { extrairPixLocal } from "@/lib/pixExtractor";
import { criarCasadorPorArquivo } from "@/lib/clienteMatch";
import {
  definirLeitores,
  leitoresAtuais,
  leitoresSalvos,
  leitoresSugeridos,
  LEITORES_MAXIMO,
} from "@/lib/leitores";
import { processarComPool } from "@/lib/loteExtracao";
import { useLoteExtracao } from "@/lib/useLoteExtracao";
import { RelatorioLote } from "@/components/pix/RelatorioLote";
import { useAppState } from "@/lib/app-state";
import type { PixExtracao, PixExtracaoStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { formatarDataHoraAbsoluta } from "@/lib/format";
import { paraBr, paraIsoDataHora } from "@/lib/dataBr";
import { descreverMotivoLeitura } from "@/lib/motivoLeitura";

function normalizarBusca(v: unknown): string {
  return String(v ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export const Route = createFileRoute("/pix")({
  head: () => ({
    meta: [
      { title: "Extrator de PIX — Voxcel Faturas" },
      {
        name: "description",
        content:
          "Envie faturas em PDF e acompanhe a extração automática da chave PIX de cada cliente.",
      },
      { property: "og:title", content: "Extrator de PIX — Voxcel Faturas" },
      {
        property: "og:description",
        content: "Upload de faturas em PDF com extração e vínculo automático da chave PIX.",
      },
    ],
  }),
  component: Pix,
});

const statusInfo: Record<
  PixExtracaoStatus,
  { label: string; tone: "muted" | "brand" | "success" | "warning" | "danger" }
> = {
  aguardando: { label: "Aguardando", tone: "muted" },
  processando: { label: "Processando", tone: "brand" },
  encontrado: { label: "Encontrado", tone: "success" },
  nao_encontrado: { label: "Não encontrado", tone: "warning" },
  erro: { label: "Erro", tone: "danger" },
};

function formatarTamanho(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const formatarData = formatarDataHoraAbsoluta;

function CopiarChave({ valor }: { valor: string }) {
  const [copiado, setCopiado] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(valor);
          setCopiado(true);
          setTimeout(() => setCopiado(false), 1500);
        } catch {
          // silencioso: falha de permissão do navegador
        }
      }}
      className="focus-ring text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center rounded"
      aria-label="Copiar chave PIX"
      title="Copiar chave PIX"
    >
      {copiado ? <Check className="text-success size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}

// Operador pode soltar um .zip de faturas: abre no navegador (JSZip, já
// usado na importação) e trata cada PDF de dentro como arquivo solto.
async function expandirZips(files: File[]): Promise<File[]> {
  const saida: File[] = [];
  for (const f of files) {
    if (!/\.zip$/i.test(f.name)) {
      if (f.type === "application/pdf" || /\.pdf$/i.test(f.name)) saida.push(f);
      continue;
    }
    const { default: JSZip } = await import("jszip");
    const zip = await JSZip.loadAsync(f);
    for (const entrada of Object.values(zip.files)) {
      if (entrada.dir || !/\.pdf$/i.test(entrada.name) || entrada.name.startsWith("__MACOSX/"))
        continue;
      const nome = entrada.name.split("/").pop() || entrada.name;
      saida.push(new File([await entrada.async("blob")], nome, { type: "application/pdf" }));
    }
  }
  return saida;
}

function Dropzone({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [arrastando, setArrastando] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setArrastando(true);
      }}
      onDragLeave={() => setArrastando(false)}
      onDrop={(e) => {
        e.preventDefault();
        setArrastando(false);
        expandirZips(Array.from(e.dataTransfer.files ?? []))
          .then((files) => files.length && onFiles(files))
          .catch((err) => toast.error(`Não consegui abrir o .zip: ${(err as Error).message}`));
      }}
      onClick={() => inputRef.current?.click()}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") inputRef.current?.click();
      }}
      className={cn(
        "flex cursor-pointer flex-col items-center gap-2.5 rounded-lg border border-dashed px-6 py-10 text-center transition-colors",
        arrastando
          ? "border-primary bg-primary-soft"
          : "border-border hover:border-border-strong bg-surface-sunken",
      )}
    >
      <div className="bg-surface text-primary-strong grid size-10 place-items-center rounded-lg shadow-panel">
        <Upload className="size-4.5" />
      </div>
      <div>
        <p className="text-sm font-medium">Arraste as faturas em PDF (ou um .zip) aqui</p>
        <p className="text-subtle mt-0.5 text-xs">ou clique para selecionar um ou mais arquivos</p>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="application/pdf,.zip"
        multiple
        className="hidden"
        onChange={(e) => {
          expandirZips(Array.from(e.target.files ?? []))
            .then((files) => files.length && onFiles(files))
            .catch((err) => toast.error(`Não consegui abrir o .zip: ${(err as Error).message}`));
          e.target.value = "";
        }}
      />
    </div>
  );
}

// [2026-10] Sem teto de quantidade/tamanho total do lote (antes 100 arquivos / 300MB): `File` é só uma referência ao disco até ser lido.
// [2026-12] O lote não anda mais em PACOTES de 10 que esperavam o mais lento (3 PDFs por vez): é um pool CONTÍNUO com tantos PDFs ao mesmo
// tempo quanto a máquina aguenta (lib/leitores.ts, ajustável na tela) -- cada PDF que termina já puxa o próximo.

type ResumoVerificacao = {
  total: number;
  processados: number;
  encontrados: number;
  semSucesso: number;
};

function Pix() {
  const { clientes, refreshClientes } = useAppState();
  const [arquivos, setArquivos] = useState<File[]>([]);
  const [enviando, setEnviando] = useState(false);
  const [erroEnvio, setErroEnvio] = useState<string | null>(null);
  // [2026-12] Relatório do lote (uma linha por PDF) -- substitui o "N / M processados" de uma linha só.
  const lote = useLoteExtracao();
  const [leitoresSel, setLeitoresSel] = useState("auto");
  const [leitoresAuto, setLeitoresAuto] = useState(2);
  useEffect(() => {
    setLeitoresAuto(leitoresSugeridos());
    const salvo = leitoresSalvos();
    if (salvo) setLeitoresSel(String(salvo));
  }, []);

  const [vinculando, setVinculando] = useState<PixExtracao | null>(null);
  const [clienteEscolhido, setClienteEscolhido] = useState("");
  const [salvandoVinculo, setSalvandoVinculo] = useState(false);
  const [erroVinculo, setErroVinculo] = useState<string | null>(null);

  const [verificando, setVerificando] = useState(false);
  const [resumoVerificacao, setResumoVerificacao] = useState<ResumoVerificacao | null>(null);
  const [erroVerificacao, setErroVerificacao] = useState<string | null>(null);

  // [perf] useQuery em vez de useEffect+useState -- cacheia entre trocas de
  // aba (não recarrega do zero toda vez que volta pra Extrator de PIX) e
  // ainda mantém o polling de 4s enquanto houver extração
  // aguardando/processando (`refetchInterval` dinâmico, baseado no último
  // resultado já cacheado -- mesmo comportamento de antes, só sem o
  // useEffect+setInterval manual).
  const {
    data: extracoesData,
    isLoading: carregando,
    error: erroListaObj,
    refetch: carregar,
  } = useQuery({
    queryKey: ["pix-extracoes"],
    // per_page 5000 (máx. do backend): o padrão era 1000 e a lista cortava
    // em silêncio o que passava disso, as mais antigas sumiam sem aviso.
    queryFn: () => api.pix.listar({ per_page: 5000 }),
    refetchInterval: (query) => {
      const data = query.state.data;
      const pendente =
        Array.isArray(data) &&
        data.some((e) => e.status === "aguardando" || e.status === "processando");
      return pendente ? 4000 : false;
    },
  });
  const extracoes = useMemo(
    () => (Array.isArray(extracoesData) ? extracoesData : []),
    [extracoesData],
  );
  const erroLista = erroListaObj ? (erroListaObj as Error).message : null;

  // [2026-10] Pesquisa na lista: arquivo, cliente, chave Pix (ou pedaço dela)
  // e status. Sem acento/maiúscula, vários termos = todos precisam bater.
  const [busca, setBusca] = useState("");
  // [2026-10] Filtros pra separar o que importa numa lista de mil+ linhas:
  // situação, vínculo com cliente e faixa de data da extração.
  type FiltroSituacao = "todas" | "encontrado" | "problema" | "pendente";
  const [situacao, setSituacao] = useState<FiltroSituacao>("todas");
  const [vinculo, setVinculo] = useState<"todos" | "vinculado" | "sem_cliente">("todos");
  const [dataDe, setDataDe] = useState("");
  const [dataAte, setDataAte] = useState("");
  const filtrosAtivos = situacao !== "todas" || vinculo !== "todos" || Boolean(dataDe || dataAte);
  const extracoesFiltradas = useMemo(() => {
    const termos = normalizarBusca(busca).split(" ").filter(Boolean);
    const passaFiltros = (e: PixExtracao) => {
      if (situacao === "encontrado" && e.status !== "encontrado") return false;
      if (situacao === "problema" && e.status !== "erro" && e.status !== "nao_encontrado")
        return false;
      if (situacao === "pendente" && e.status !== "aguardando" && e.status !== "processando")
        return false;
      if (vinculo === "vinculado" && !e.cliente_id) return false;
      if (vinculo === "sem_cliente" && e.cliente_id) return false;
      if (dataDe || dataAte) {
        const dia = paraIsoDataHora(e.criado_em);
        if (dataDe && dia && dia < dataDe) return false;
        if (dataAte && dia && dia > dataAte) return false;
      }
      return true;
    };
    const base = filtrosAtivos ? extracoes.filter(passaFiltros) : extracoes;
    if (termos.length === 0) return base;
    return base.filter((e) => {
      const alvo = normalizarBusca(
        [
          e.arquivo,
          e.cliente_nome,
          e.pix_code,
          e.valor,
          e.vencimento,
          statusInfo[e.status]?.label,
          e.erro,
        ].join(" "),
      );
      return termos.every((t) => alvo.includes(t));
    });
  }, [extracoes, busca, situacao, vinculo, dataDe, dataAte, filtrosAtivos]);

  // [paginação] 10 extrações por página (antes 50 -- lista longa demais).
  const TAMANHO_PAGINA = 10;
  const [pagina, setPagina] = useState(1);
  const totalPaginas = Math.max(1, Math.ceil(extracoesFiltradas.length / TAMANHO_PAGINA));
  const paginaSegura = Math.min(pagina, totalPaginas);
  const extracoesPaginadas = useMemo(
    () =>
      extracoesFiltradas.slice((paginaSegura - 1) * TAMANHO_PAGINA, paginaSegura * TAMANHO_PAGINA),
    [extracoesFiltradas, paginaSegura],
  );

  // [2026-08] "Opção 2": extração rodando no BACKEND em vez do navegador --
  // útil quando o aparelho é fraco ou o navegador trava com muitos PDFs.
  // Mais lenta de propósito (1 arquivo por vez, esperando cada resposta
  // antes do próximo) -- é o que garante não faltar RAM no servidor (ver
  // backend/src/services/extratorServidorPix.js).
  const [modoExtracao, setModoExtracao] = useState<"navegador" | "servidor">("navegador");

  const tamanhoTotalMb = useMemo(
    () => arquivos.reduce((soma, f) => soma + f.size, 0) / (1024 * 1024),
    [arquivos],
  );

  function adicionarArquivos(novos: File[]) {
    setArquivos((prev) => [...prev, ...novos]);
    setErroEnvio(null);
  }

  // Aquecimento: ao escolher os PDFs já carrega o OCR (worker + motor + idioma) em segundo plano; a 1ª leitura não paga essa espera.
  useEffect(() => {
    if (arquivos.length > 0 && modoExtracao === "navegador") void aquecerOcr();
  }, [arquivos.length > 0, modoExtracao]); // eslint-disable-line react-hooks/exhaustive-deps

  function removerArquivo(idx: number) {
    setArquivos((prev) => prev.filter((_, i) => i !== idx));
  }

  // Pipeline 100% no navegador: o Pix vem do QR e Código/vencimento/valor/nome do texto embutido ou do OCR local (nada do PDF sai do
  // navegador). O backend só entra depois, pra: 1) guardar o PDF no Storage e associá-lo ao cliente casado (POST /clientes/:id/pdf) e
  // 2) registrar a extração (POST /boletos/salvar-pix, só JSON).
  // [2026-12] Cada PDF vira uma linha do relatório do lote; `somenteIds` reprocessa só os que falharam. Se o PDF não puder ser anexado ao cliente
  // (erro de rede/servidor), o Pix AINDA é salvo -- o que a planilha precisa -- e o aviso fica no detalhe da linha.
  async function extrair(somenteIds?: number[]) {
    if (!somenteIds && !arquivos.length) return;
    setEnviando(true);
    setErroEnvio(null);
    if (somenteIds) lote.recolocarNaFila(somenteIds);
    else lote.iniciar(arquivos);
    const ids = somenteIds ?? arquivos.map((_, i) => i);
    const casar = criarCasadorPorArquivo(clientes); // nomes normalizados uma vez só (antes: a cada arquivo)

    await processarComPool(ids, leitoresAtuais(), async (id) => {
      const arquivo = lote.arquivo(id);
      if (!arquivo) return;
      const t0 = Date.now();
      lote.atualizar(id, { situacao: "lendo" });
      try {
        const { dados, cabecalho } = await extrairDadosPixCompleto(arquivo, arquivo.name);
        // Casa o arquivo com um cliente já cadastrado pelo nome do arquivo (no navegador, contra a lista já carregada). Isso NÃO depende de
        // ter achado o Pix: sem Pix mas com cliente, o PDF ainda é anexado a ele.
        const clienteCasado = casar(arquivo.name);
        lote.atualizar(id, {
          situacao: "enviando",
          pix: Boolean(dados),
          codigo: cabecalho?.codigo ?? null,
          vencimento: cabecalho?.vencimento ?? null,
          valor: cabecalho?.valor ?? null,
          nomeLido: cabecalho?.nome ?? null,
          motivo: cabecalho?.motivo ?? null,
          cliente: clienteCasado?.nome ?? null,
        });

        if (!dados && !clienteCasado) {
          // Nem Pix nem cliente pra esse arquivo -- nada foi feito com ele de verdade.
          lote.atualizar(id, {
            situacao: "falha",
            detalhe:
              "Pix não encontrado no PDF e nenhum cliente cadastrado com esse nome de arquivo.",
            ms: Date.now() - t0,
          });
          return;
        }

        let avisoPdf = "";
        if (clienteCasado) {
          try {
            await api.clientes.uploadPdf(clienteCasado.id, arquivo, dados);
          } catch (e) {
            if (!dados) throw e; // sem Pix, anexar o PDF era a única coisa a fazer
            avisoPdf = ` O PDF não foi anexado ao cliente (${(e as Error).message}); o Pix foi salvo.`;
          }
        }

        if (dados) {
          await api.boletos.salvarPix({
            pixCopiaCola: dados.pixCopiaCola,
            valor: dados.valor,
            vencimento: dados.vencimento,
            linhaDigitavel: dados.linhaDigitavel,
            arquivo: arquivo.name,
            clienteId: clienteCasado?.id,
            codigo: dados.codigo,
            nome: dados.nome,
            cpf: dados.cpf,
            leituraMotivo: dados.leituraMotivo,
          });
          lote.atualizar(id, {
            situacao: clienteCasado ? "salvo" : "salvo_sem_cliente",
            detalhe:
              (clienteCasado
                ? `Cliente: ${clienteCasado.nome}.`
                : "Nenhum cliente cadastrado com esse nome de arquivo — vincule na lista abaixo.") +
              avisoPdf,
            ms: Date.now() - t0,
          });
        } else {
          lote.atualizar(id, {
            situacao: "sem_pix",
            detalhe: `Pix não encontrado no PDF (pode ser imagem de baixa resolução: cole a chave na ficha do cliente). PDF anexado a ${clienteCasado!.nome}.`,
            ms: Date.now() - t0,
          });
        }
      } catch (e) {
        // Um arquivo com erro (rede, servidor, PDF corrompido) não derruba o resto: só essa linha vira falha.
        lote.atualizar(id, {
          situacao: "falha",
          detalhe: (e as Error).message,
          ms: Date.now() - t0,
        });
      }
    });

    lote.finalizar();
    if (!somenteIds) setArquivos([]);
    setEnviando(false);
    await carregar();
  }

  // Mesma ideia de `extrair()` (mesmo pacote de arquivos, mesmo resumo de
  // progresso na tela), mas manda CADA PDF pro backend processar, UM DE CADA
  // VEZ -- espera a resposta de um antes de mandar o próximo (nunca em
  // paralelo, nem em pacotes de 10 como o modo navegador). É o próprio
  // front que garante isso aqui: o backend até tem uma fila interna também
  // (ver executarSequencial em extratorServidorPix.js), mas essa dupla
  // garantia é intencional -- não depende só do servidor se comportar bem.
  //
  // Diferença importante pro modo navegador: aqui o servidor só extrai o
  // Pix e já tenta casar/gravar no cliente pelo nome do arquivo -- ele NÃO
  // sobe o PDF em si pro Storage (evita todo tráfego/armazenamento extra
  // nesse modo, que já é mais pesado por natureza). Se também quiser
  // guardar o PDF anexado ao cliente, use "Upload de faturas avulsas" (aba
  // Faturas) depois, ou o modo navegador (que já faz os dois juntos).
  async function extrairNoServidor() {
    if (!arquivos.length) return;
    setEnviando(true);
    setErroEnvio(null);
    lote.iniciar(arquivos);

    for (let id = 0; id < arquivos.length; id++) {
      const arquivo = arquivos[id]!;
      const t0 = Date.now();
      lote.atualizar(id, { situacao: "enviando" });
      try {
        const resultado = await api.pix.extrairNoServidor(arquivo);
        if (resultado?.encontrado) {
          lote.atualizar(id, {
            situacao: resultado.cliente_id ? "salvo" : "salvo_sem_cliente",
            pix: true,
            codigo: resultado.codigo ?? null,
            vencimento: resultado.vencimento ?? null,
            valor: resultado.valor ?? null,
            nomeLido: resultado.nome ?? null,
            cliente: resultado.cliente_nome ?? null,
            detalhe: resultado.cliente_id
              ? `Cliente: ${resultado.cliente_nome ?? ""}.`
              : "Nenhum cliente cadastrado com esse nome de arquivo — vincule na lista abaixo.",
            ms: Date.now() - t0,
          });
        } else {
          lote.atualizar(id, {
            situacao: "sem_pix",
            detalhe: "O servidor não achou o Pix neste PDF.",
            ms: Date.now() - t0,
          });
        }
      } catch (e) {
        lote.atualizar(id, {
          situacao: "falha",
          detalhe: (e as Error).message,
          ms: Date.now() - t0,
        });
      }
    }

    lote.finalizar();
    setArquivos([]);
    setEnviando(false);
    await carregar();
  }

  // "Rodar verificação": varre clientes que já têm PDF mas ficaram sem Pix
  // (Worker fora do ar na hora, boleto com layout raro, etc.) e tenta achar
  // o QR de novo, 100% local -- baixa o PDF já salvo (signed URL) e roda o
  // mesmo scanner de canto usado no upload normal (ver pixExtractor.ts). Achou:
  // grava só o Pix (propaga pra números vinculados do mesmo cliente, se
  // houver -- ver backend/src/lib/faturaPropagacao.js).
  async function rodarVerificacao() {
    setVerificando(true);
    setErroVerificacao(null);
    setResumoVerificacao(null);
    try {
      const semPix = await listarTodosClientes({ com_pdf: true, sem_pix: true });
      const lista: typeof clientes = Array.isArray(semPix) ? semPix : [];
      const total = lista.length;
      setResumoVerificacao({ total, processados: 0, encontrados: 0, semSucesso: 0 });

      await processarComPool(lista, leitoresAtuais(), async (cliente) => {
        try {
          if (!cliente.pdf_url) throw new Error("sem pdf_url");
          // `cliente.pdf_url` é um path do proxy autenticado (ver
          // arquivos.routes.js) -- exige Authorization: Bearer, que um
          // `fetch` cru não manda. Sem isso, cai em 401 na hora pra TODO
          // cliente (por isso a verificação parecia "instantânea" e nunca
          // achava nada -- ver api.js pro helper certo).
          const blob = await buscarBlobArquivoProtegido(cliente.pdf_url);
          const resultado = await extrairPixLocal(blob);

          if (resultado?.pixCopiaCola) {
            await api.clientes.atualizarPix(cliente.id, resultado.pixCopiaCola);
            setResumoVerificacao((prev) =>
              prev
                ? { ...prev, processados: prev.processados + 1, encontrados: prev.encontrados + 1 }
                : prev,
            );
          } else {
            setResumoVerificacao((prev) =>
              prev
                ? { ...prev, processados: prev.processados + 1, semSucesso: prev.semSucesso + 1 }
                : prev,
            );
          }
        } catch {
          setResumoVerificacao((prev) =>
            prev
              ? { ...prev, processados: prev.processados + 1, semSucesso: prev.semSucesso + 1 }
              : prev,
          );
        }
      });

      await refreshClientes();
    } catch (e) {
      setErroVerificacao((e as Error).message);
    } finally {
      setVerificando(false);
    }
  }

  function abrirVinculo(extracao: PixExtracao) {
    setVinculando(extracao);
    setClienteEscolhido(extracao.cliente_id ?? "");
    setErroVinculo(null);
  }

  async function confirmarVinculo() {
    if (!vinculando || !clienteEscolhido) return;
    setSalvandoVinculo(true);
    setErroVinculo(null);
    try {
      await api.pix.aplicarNoCliente(vinculando.id, clienteEscolhido);
      setVinculando(null);
      await carregar();
    } catch (e) {
      setErroVinculo((e as Error).message);
    } finally {
      setSalvandoVinculo(false);
    }
  }

  return (
    <AppShell
      title="Extrator de PIX"
      subtitle="Envie faturas em PDF e a chave PIX de cada cliente é extraída automaticamente"
    >
      <div>
        <div className="space-y-6">
          <SectionCard
            titulo="Enviar faturas"
            descricao={`Selecione um ou mais PDFs de fatura para extrair a chave PIX. Sem limite de quantidade -- vários PDFs são lidos ao mesmo tempo, conforme o seu computador.`}
            acoes={
              <Botao
                variante="primary"
                onClick={() =>
                  modoExtracao === "servidor" ? void extrairNoServidor() : void extrair()
                }
                disabled={enviando || arquivos.length === 0}
              >
                {enviando ? "Enviando…" : "Extrair PIX"}
              </Botao>
            }
          >
            <div className="space-y-4">
              {/* [2026-08] "Opção 2" de extração: no servidor, 1 PDF por vez --
                  ver comentário de extrairNoServidor() acima e CONTEXTO.md. */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-subtle font-medium">Onde processar:</span>
                <button
                  type="button"
                  onClick={() => setModoExtracao("navegador")}
                  disabled={enviando}
                  className={cn(
                    "rounded-full border px-3 py-1 font-medium transition-colors",
                    modoExtracao === "navegador"
                      ? "border-primary bg-primary-soft text-primary-strong"
                      : "border-border text-subtle hover:border-border-strong",
                  )}
                >
                  No navegador (recomendado)
                </button>
                <button
                  type="button"
                  onClick={() => setModoExtracao("servidor")}
                  disabled={enviando}
                  className={cn(
                    "rounded-full border px-3 py-1 font-medium transition-colors",
                    modoExtracao === "servidor"
                      ? "border-primary bg-primary-soft text-primary-strong"
                      : "border-border text-subtle hover:border-border-strong",
                  )}
                >
                  No servidor (1 por vez, mais lento)
                </button>
              </div>
              {modoExtracao === "servidor" && (
                <Aviso tone="warning">
                  Modo alternativo: cada PDF é processado no servidor, um de cada vez (o próximo só
                  começa quando o anterior terminar), pra não sobrecarregar a memória do servidor. É
                  mais lento que o modo navegador — use quando o aparelho não conseguir processar
                  localmente. Neste modo o PDF em si não é anexado ao cliente, só a chave PIX
                  encontrada.
                </Aviso>
              )}

              {modoExtracao === "navegador" && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-subtle font-medium">PDFs lidos ao mesmo tempo:</span>
                  <Seletor
                    value={leitoresSel}
                    disabled={enviando}
                    onChange={(e) => {
                      setLeitoresSel(e.target.value);
                      definirLeitores(e.target.value === "auto" ? null : Number(e.target.value));
                    }}
                    aria-label="PDFs lidos ao mesmo tempo"
                    className="h-8 w-auto text-xs"
                  >
                    <option value="auto">Automático ({leitoresAuto})</option>
                    {Array.from({ length: LEITORES_MAXIMO }, (_, i) => i + 1).map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </Seletor>
                  <span className="text-subtle">
                    Mais = mais rápido, mas usa mais memória e processador do computador.
                  </span>
                </div>
              )}

              <Dropzone onFiles={adicionarArquivos} />

              {arquivos.length > 0 && (
                <>
                  <p className="text-subtle text-xs">
                    {arquivos.length} arquivo(s) selecionado(s) — {tamanhoTotalMb.toFixed(1)} MB no
                    total.
                  </p>
                  <ul className="divide-border border-border divide-y rounded-md border">
                    {arquivos.map((f, idx) => (
                      <li
                        key={`${f.name}-${idx}`}
                        className="flex items-center justify-between gap-3 px-3 py-2"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FileText className="text-subtle size-4 shrink-0" />
                          <span className="truncate text-sm">{f.name}</span>
                          <span className="text-subtle shrink-0 text-xs">
                            {formatarTamanho(f.size)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => removerArquivo(idx)}
                          className="focus-ring text-subtle hover:text-destructive shrink-0"
                          aria-label="Remover arquivo"
                        >
                          <X className="size-4" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {erroEnvio && <Aviso tone="danger">{erroEnvio}</Aviso>}
            </div>
          </SectionCard>

          {lote.itens.length > 0 && (
            <RelatorioLote
              itens={lote.itens}
              inicio={lote.inicio}
              fim={lote.fim}
              ativo={enviando}
              onReprocessar={(ids) => void extrair(ids)}
              onFechar={lote.limpar}
            />
          )}

          <SectionCard
            titulo="Extrações"
            descricao="Status de extração da chave PIX por fatura enviada."
            flush
            bodyClassName="p-0"
          >
            {extracoes.length > 0 && (
              <div className="border-border flex flex-wrap items-center gap-2 border-b px-4 py-3">
                <Busca
                  value={busca}
                  onChange={(e) => {
                    setBusca(e.target.value);
                    setPagina(1);
                  }}
                  placeholder="Pesquisar por Pix, cliente ou arquivo"
                  aria-label="Pesquisar extrações de Pix"
                  className="w-full sm:max-w-sm"
                />
                <Seletor
                  value={situacao}
                  onChange={(e) => {
                    setSituacao(e.target.value as FiltroSituacao);
                    setPagina(1);
                  }}
                  aria-label="Filtrar por situação"
                  className="w-auto"
                >
                  <option value="todas">Situação: todas</option>
                  <option value="encontrado">Com chave encontrada</option>
                  <option value="problema">Com erro / não encontrada</option>
                  <option value="pendente">Em andamento</option>
                </Seletor>
                <Seletor
                  value={vinculo}
                  onChange={(e) => {
                    setVinculo(e.target.value as typeof vinculo);
                    setPagina(1);
                  }}
                  aria-label="Filtrar por vínculo com cliente"
                  className="w-auto"
                >
                  <option value="todos">Cliente: todos</option>
                  <option value="vinculado">Com cliente</option>
                  <option value="sem_cliente">Sem cliente</option>
                </Seletor>
                <Campo
                  type="date"
                  value={dataDe}
                  onChange={(e) => {
                    setDataDe(e.target.value);
                    setPagina(1);
                  }}
                  aria-label="Extraídas a partir de"
                  title="Extraídas a partir de"
                  className="w-auto"
                />
                <Campo
                  type="date"
                  value={dataAte}
                  onChange={(e) => {
                    setDataAte(e.target.value);
                    setPagina(1);
                  }}
                  aria-label="Extraídas até"
                  title="Extraídas até"
                  className="w-auto"
                />
                {filtrosAtivos && (
                  <Botao
                    variante="ghost"
                    tamanho="sm"
                    onClick={() => {
                      setSituacao("todas");
                      setVinculo("todos");
                      setDataDe("");
                      setDataAte("");
                      setPagina(1);
                    }}
                  >
                    Limpar filtros
                  </Botao>
                )}
                {(busca.trim() || filtrosAtivos) && (
                  <span className="text-subtle text-xs">
                    {extracoesFiltradas.length} de {extracoes.length}
                  </span>
                )}
                <div className="ml-auto">
                  <LimparExtracoesPix />
                </div>
              </div>
            )}
            {erroLista ? (
              <div className="p-5">
                <Aviso tone="danger">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span>{erroLista}</span>
                    <Botao tamanho="sm" variante="outline" onClick={() => carregar()}>
                      <RefreshCcw className="size-3.5" />
                      Tentar novamente
                    </Botao>
                  </div>
                </Aviso>
              </div>
            ) : carregando ? (
              <TabelaWrap>
                <tbody>
                  <LinhasEsqueleto colunas={9} />
                </tbody>
              </TabelaWrap>
            ) : extracoes.length === 0 ? (
              <EmptyState
                icon={KeyRound}
                titulo="Nenhuma fatura processada ainda."
                descricao="Envie um PDF de fatura acima para começar a extrair chaves PIX."
              />
            ) : extracoesFiltradas.length === 0 ? (
              <EmptyState
                icon={KeyRound}
                titulo="Nenhum Pix encontrado."
                descricao="Nada bate com a pesquisa ou com os filtros. Tente outro nome, arquivo ou pedaço da chave, ou limpe os filtros."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[68rem] border-collapse text-left">
                  <thead>
                    <tr className="border-border border-b">
                      <th className="th-cell">Arquivo</th>
                      <th className="th-cell">Cliente</th>
                      <th className="th-cell">Código (OS)</th>
                      <th className="th-cell">Vencimento</th>
                      <th className="th-cell">Valor</th>
                      <th className="th-cell">Chave PIX</th>
                      <th className="th-cell">Status</th>
                      <th className="th-cell">Data</th>
                      <th className="th-cell text-right">Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {extracoesPaginadas.map((e) => {
                      const info = statusInfo[e.status] ?? statusInfo.aguardando;
                      const motivo = e.pix_code ? descreverMotivoLeitura(e.leitura_motivo) : null;
                      return (
                        <tr key={e.id} className="border-border border-t align-top">
                          <td className="td-cell max-w-[15rem]">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <FileText className="text-subtle size-3.5 shrink-0" />
                              <span className="min-w-0 truncate" title={e.arquivo}>
                                {e.arquivo}
                              </span>
                            </span>
                          </td>
                          <td className="td-cell max-w-[13rem]">
                            <span className="block truncate" title={e.cliente_nome ?? undefined}>
                              {e.cliente_nome ?? <span className="text-subtle">Não vinculado</span>}
                            </span>
                          </td>
                          <td className="td-cell whitespace-nowrap text-xs">
                            {/* [2026-12] O que foi LIDO do PDF e casa a linha da planilha. Sem Código, a planilha não encontra este PDF. */}
                            {e.codigo ? (
                              <span
                                className="font-mono font-medium tabular-nums"
                                title="Código (OS) lido do PDF -- é com ele (e com o vencimento) que a planilha casa este Pix"
                              >
                                {e.codigo}
                              </span>
                            ) : e.pix_code ? (
                              <span
                                className="text-warning"
                                title="O Código não foi lido deste PDF -- a planilha não vai casar este Pix"
                              >
                                não lido
                              </span>
                            ) : (
                              <span className="text-subtle">—</span>
                            )}
                            {/* Por que faltou Código/vencimento (OCR indisponível, erro ao abrir o PDF...). */}
                            {motivo && (
                              <p className="text-warning mt-0.5 max-w-[14rem] text-[11px] whitespace-normal">
                                {motivo}
                              </p>
                            )}
                          </td>
                          <td className="td-cell whitespace-nowrap text-xs">
                            {/* [2026-12] Vencimento lido do boleto: a planilha só casa com vencimento EXATAMENTE igual. */}
                            {e.vencimento ? (
                              <span className="font-medium tabular-nums">
                                {paraBr(e.vencimento) || e.vencimento}
                              </span>
                            ) : e.pix_code ? (
                              <span
                                className="text-warning"
                                title="O vencimento não foi lido deste PDF -- a planilha não vai casar este Pix"
                              >
                                não lido
                              </span>
                            ) : (
                              <span className="text-subtle">—</span>
                            )}
                          </td>
                          <td className="td-cell whitespace-nowrap text-xs tabular-nums">
                            {e.valor ? e.valor : <span className="text-subtle">—</span>}
                          </td>
                          <td className="td-cell max-w-[14rem]">
                            {e.pix_code ? (
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className="min-w-0 truncate font-mono text-xs"
                                  title={e.pix_code}
                                >
                                  {e.pix_code}
                                </span>
                                <CopiarChave valor={e.pix_code} />
                              </span>
                            ) : (
                              <span className="text-subtle">—</span>
                            )}
                          </td>
                          <td className="td-cell">
                            <div className="space-y-1">
                              <StatusPill tone={info.tone} dot pulse={e.status === "processando"}>
                                {info.label}
                              </StatusPill>
                              {e.erro && (
                                <p className="text-destructive max-w-[14rem] text-[11px] text-pretty">
                                  {e.erro}
                                </p>
                              )}
                            </div>
                          </td>
                          <td className="td-cell text-subtle text-xs whitespace-nowrap">
                            {formatarData(e.criado_em)}
                          </td>
                          <td className="td-cell">
                            <div className="flex flex-wrap justify-end gap-2">
                              {!e.cliente_id && (
                                <Botao
                                  tamanho="sm"
                                  variante="ghost"
                                  onClick={() => abrirVinculo(e)}
                                  className="whitespace-nowrap"
                                >
                                  <Link2 className="size-3.5" />
                                  Vincular
                                </Botao>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <Paginacao
              paginaAtual={paginaSegura}
              totalPaginas={totalPaginas}
              totalItens={extracoesFiltradas.length}
              tamanhoPagina={TAMANHO_PAGINA}
              onMudarPagina={setPagina}
            />
          </SectionCard>

          <div className="grid items-start gap-6 lg:grid-cols-2">
            <SectionCard
              titulo="Rodar verificação"
              descricao="Revarre clientes que já têm PDF de fatura mas ficaram sem Pix (Worker fora do ar, layout raro etc.) e tenta achar o QR de novo, direto no seu navegador."
              acoes={
                <Botao variante="secondary" onClick={rodarVerificacao} disabled={verificando}>
                  {verificando ? "Verificando…" : "Rodar verificação"}
                </Botao>
              }
            >
              <div className="space-y-2">
                {resumoVerificacao && (
                  <>
                    <div className="bg-surface-sunken h-1.5 w-full overflow-hidden rounded-full">
                      <div
                        className="bg-primary h-full rounded-full transition-all"
                        style={{
                          width: `${resumoVerificacao.total ? (resumoVerificacao.processados / resumoVerificacao.total) * 100 : 0}%`,
                        }}
                      />
                    </div>
                    <p className="text-subtle text-xs">
                      {resumoVerificacao.total === 0 ? (
                        "Nenhum cliente com PDF pendente de Pix no momento."
                      ) : (
                        <>
                          {resumoVerificacao.processados} / {resumoVerificacao.total} processado(s)
                          {resumoVerificacao.processados > 0 && (
                            <>
                              {" — "}
                              <span className="text-success">
                                {resumoVerificacao.encontrados} achado(s)
                              </span>
                              {resumoVerificacao.semSucesso > 0 && (
                                <>
                                  {", "}
                                  <span className="text-muted-foreground">
                                    {resumoVerificacao.semSucesso} sem sucesso
                                  </span>
                                </>
                              )}
                            </>
                          )}
                          {!verificando &&
                            resumoVerificacao.processados === resumoVerificacao.total &&
                            resumoVerificacao.total > 0 &&
                            " — concluído."}
                        </>
                      )}
                    </p>
                  </>
                )}
                {erroVerificacao && <Aviso tone="danger">{erroVerificacao}</Aviso>}
              </div>
            </SectionCard>

            <SectionCard
              titulo="Planilha oficial (Google Sheets)"
              descricao="Depois de extrair, envie os Pix pra planilha oficial do supervisor. Vão os Pix de todos os operadores; só células de Pix vazias são preenchidas."
            >
              <BotaoAtualizarPlanilhaPix />
            </SectionCard>
          </div>

          <details className="panel group px-4 py-3 sm:px-5">
            <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-sm font-medium select-none">
              Como funciona
            </summary>
            <div className="mt-4">
              <ol className="space-y-4">
                {[
                  {
                    titulo: "1. Envie a fatura",
                    descricao: `Faça upload de um ou mais PDFs de fatura, um por cliente. Lidos vários ao mesmo tempo, conforme o seu computador.`,
                  },
                  {
                    titulo: "2. Extração automática",
                    descricao:
                      "O PDF é lido no seu navegador e enviado, página por página, ao serviço de OCR até localizar a chave PIX.",
                  },
                  {
                    titulo: "3. Vínculo com o cliente",
                    descricao:
                      "Pelo nome do arquivo, o PIX e o próprio PDF são associados automaticamente ao cliente já cadastrado. Sem casamento, vincule manualmente na lista abaixo.",
                  },
                ].map((passo) => (
                  <li key={passo.titulo} className="flex gap-3">
                    <div className="bg-primary-soft text-primary-strong mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold">
                      {passo.titulo.charAt(0)}
                    </div>
                    <div>
                      <p className="text-sm font-medium">{passo.titulo}</p>
                      <p className="text-muted-foreground mt-0.5 text-xs text-pretty">
                        {passo.descricao}
                      </p>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          </details>
        </div>
      </div>
      <Dialog open={!!vinculando} onOpenChange={(open) => !open && setVinculando(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Vincular cliente</DialogTitle>
            <DialogDescription>
              Escolha o cliente que corresponde ao arquivo "{vinculando?.arquivo}".
            </DialogDescription>
          </DialogHeader>
          <select
            value={clienteEscolhido}
            onChange={(e) => setClienteEscolhido(e.target.value)}
            className="focus-ring bg-surface text-foreground border-border h-9 w-full rounded-md border px-2.5 text-sm"
          >
            <option value="">Selecione um cliente</option>
            {clientes.map((c) => (
              <option key={c.id} value={c.id}>
                {c.nome}
              </option>
            ))}
          </select>
          {erroVinculo && <Aviso tone="danger">{erroVinculo}</Aviso>}
          <DialogFooter>
            <Botao variante="outline" onClick={() => setVinculando(null)}>
              Cancelar
            </Botao>
            <Botao
              variante="primary"
              onClick={confirmarVinculo}
              disabled={salvandoVinculo || !clienteEscolhido}
            >
              {salvandoVinculo ? "Salvando…" : "Vincular"}
            </Botao>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

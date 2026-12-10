// Extração de dados do boleto, 100% no navegador do operador -- NENHUM serviço externo.
//   - Pix "copia e cola": QR Code lido do bitmap da página (jsQR), ver `src/lib/pixExtractor.ts`.
//   - Código (OS), vencimento, valor, nome: texto embutido -> OCR local (Tesseract.js servido do próprio site), ver `camposBoleto.ts`.
// [2026-12] O Worker externo `processo-de-pdf` (OCR.space) foi APOSENTADO: nada do PDF sai mais do navegador (o nome do arquivo
// permanece, por compatibilidade com quem importa `extrairDadosPixViaWorker`).
//
// `pdfjs-dist` é importado dinamicamente (nunca no topo do módulo) porque este projeto roda com SSR (TanStack Start/Nitro).
import { extrairPixLocal, extrairPixEmLotes } from "@/lib/pixExtractor";
import { detalheCurto, extrairCamposDoBoleto } from "@/lib/camposBoleto";
import { aquecerOcrLocal, type AmbienteOcr } from "@/lib/ocrLocal";
import { leitoresAtuais } from "@/lib/leitores";
export { extrairPixEmLotes };

export type DadosPix = {
  pixCopiaCola: string;
  valor: string | null;
  vencimento: string | null;
  linhaDigitavel: string | null;
  codigo: string | null; // "Código" do cabeçalho, ex "010/022067040"
  nome: string | null; // nome do titular lido no cabeçalho (best-effort)
  cpf: string | null; // [2026-12] CPF do titular (só dígitos; pode ser parcial) -- casa planilhas sem coluna de nome
  // [2026-12] Por que faltou Código/vencimento (ver motivoDaLeitura em camposBoleto.ts); null = os dois foram lidos.
  leituraMotivo: string | null;
};

type CamposOcr = {
  pixCopiaColaTexto: string | null; // último recurso: Pix como texto impresso, achado pelo OCR (raro)
  valor: string | null;
  vencimento: string | null;
  linhaDigitavel: string | null;
  codigo: string | null;
  nome: string | null;
  cpf: string | null;
  motivoLeitura: string | null;
};


async function carregarPdfjs() {
  const pdfjsLib = await import("pdfjs-dist");
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url,
  ).href;
  return pdfjsLib;
}

// OCR local (principal): Tesseract.js carregado sob demanda. [2026-12] Worker, motor WASM e modelo de português vêm do PRÓPRIO
// site (public/tesseract/, copiado por scripts/copiar-tesseract.mjs) -- sem jsDelivr no caminho. Se esses arquivos não existirem
// (build sem a cópia), cai no CDN como antes.
const OCR_PROPRIO = {
  workerPath: "/tesseract/worker.min.js",
  corePath: "/tesseract/core",
  langPath: "/tesseract/lang",
};
// 2º caminho: o mesmo modelo, SEM compressão (`gzip: false` => baixa `por.traineddata`): se o servidor entregar o .gz já descomprimido
// (Content-Encoding) o caminho acima quebra e este não.
const OCR_PROPRIO_SEM_GZIP = { ...OCR_PROPRIO, gzip: false };
const OCR_CDN = { langPath: "https://cdn.jsdelivr.net/npm/@tesseract.js-data/por/4.0.0_best_int" };

// Carregar o OCR (worker + motor WASM + idioma) leva alguns segundos; se passar disso, algo está bloqueado (rede, extensão, política da empresa):
// vira erro com motivo em vez de a leitura ficar parada para sempre. Um worker que terminar de carregar tarde demais é encerrado.
const LIMITE_CARGA_OCR_MS = (globalThis as { __OCR_LIMITE_MS__?: number }).__OCR_LIMITE_MS__ ?? 45_000; // (o teste automatizado encurta)
function comLimite<T extends { terminate?: () => unknown }>(carga: Promise<T>, rotulo: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let estourou = false;
    const timer = setTimeout(() => {
      estourou = true;
      reject(new Error("tempo esgotado ao carregar"));
    }, LIMITE_CARGA_OCR_MS);
    carga.then(
      (w) => {
        clearTimeout(timer);
        if (estourou) void w.terminate?.();
        else resolve(w);
      },
      (e) => {
        clearTimeout(timer);
        if (!estourou) reject(e);
      },
    );
  });
}

let caminhoOcrQueFunciona = 0; // índice em `caminhos` (ver criarWorkerTesseract)
const ambienteOcrNavegador = async (): Promise<AmbienteOcr> => {
  const { createWorker, PSM } = await import("tesseract.js");
  return {
    criarCanvas: (largura, altura) => {
      const c = document.createElement("canvas");
      c.width = largura;
      c.height = altura;
      return c;
    },
    paraImagem: (canvas) => canvas,
    // Mesmo modelo usado na validação com os 95 PDFs reais (português, ~1,4MB, cacheado pelo navegador).
    criarWorkerTesseract: async () => {
      // Caminhos em ordem: modelo do próprio site (.gz) -> do próprio site sem compressão -> CDN. Todos com limite de tempo.
      const caminhos: Array<[string, Record<string, unknown>]> = [["site", OCR_PROPRIO], ["site_sem_gz", OCR_PROPRIO_SEM_GZIP], ["cdn", OCR_CDN]];
      const falhas: string[] = [];
      // Começa pelo caminho que já funcionou (os leitores seguintes não esperam o limite de tempo dos que falham).
      for (const [rotulo, opcoes] of [...caminhos.slice(caminhoOcrQueFunciona), ...caminhos.slice(0, caminhoOcrQueFunciona)]) {
        try {
          const w = await comLimite(createWorker("por", 1, { ...opcoes, logger: () => {} }), rotulo);
          caminhoOcrQueFunciona = caminhos.findIndex(([r]) => r === rotulo);
          return w;
        } catch (err) {
          const motivo = (err as Error)?.message ?? (err ? String(err) : "sem detalhe");
          console.warn(`[pixWorkerClient] OCR (${rotulo}) indisponível:`, motivo);
          falhas.push(`${rotulo} ${motivo}`);
        }
      }
      // Todos os caminhos falharam: o erro que sobe leva os três, para o motivo mostrado na tela dizer o que houve de verdade.
      throw new Error(falhas.join("; "));
    },
    PSM: { AUTO: PSM.AUTO, SPARSE_TEXT: PSM.SPARSE_TEXT, SINGLE_LINE: PSM.SINGLE_LINE },
    // lido a cada uso: o operador pode mudar o número de leitores na tela sem recarregar (ver lib/leitores.ts)
    get maxParalelo() {
      return leitoresAtuais();
    },
  };
};

/** Chame ao selecionar arquivos: carrega o OCR em segundo plano para a 1ª leitura sair mais rápido. Nunca lança. */
export async function aquecerOcr(): Promise<void> {
  if (typeof document === "undefined") return;
  try {
    await aquecerOcrLocal(await ambienteOcrNavegador());
  } catch {
    /* o erro de verdade aparece (com motivo) na primeira leitura */
  }
}

async function extrairCamposOcr(arquivo: File | Blob, nomeArquivo: string): Promise<CamposOcr | null> {
  let doc: any = null;
  try {
    const pdfjsLib = await carregarPdfjs();
    doc = await pdfjsLib.getDocument({ data: await arquivo.arrayBuffer() }).promise;
    const { campos, fontes, motivo } = await extrairCamposDoBoleto(doc, nomeArquivo, {
      ambienteOcr: ambienteOcrNavegador,
      log: (nivel, msg) => console[nivel](msg),
    });
    console.info(`[pixWorkerClient] ${nomeArquivo}: código=${fontes.codigo ?? "—"} vencimento=${fontes.vencimento ?? "—"}${motivo ? ` (${motivo})` : ""}`);
    return campos ? { ...campos, motivoLeitura: motivo } : { pixCopiaColaTexto: null, valor: null, vencimento: null, linhaDigitavel: null, codigo: null, nome: null, cpf: null, motivoLeitura: motivo };
  } catch (err) {
    console.error("[pixWorkerClient] erro ao extrair campos do PDF:", (err as Error).message);
    return { pixCopiaColaTexto: null, valor: null, vencimento: null, linhaDigitavel: null, codigo: null, nome: null, cpf: null, motivoLeitura: `codigo_e_vencimento_nao_lidos;leitura_falhou:${detalheCurto(err)}` };
  } finally {
    try { doc?.destroy(); } catch (_) { /* noop */ }
  }
}

/** O que foi lido do cabeçalho do PDF (mesmo sem Pix): usado pelo relatório do lote. */
export type LeituraCabecalho = { codigo: string | null; vencimento: string | null; valor: string | null; nome: string | null; motivo: string | null };

// Ponto de entrada principal: roda a extração local do Pix (via QR, ver pixExtractor.ts) e o OCR de texto (local) EM PARALELO -- são
// pipelines independentes, um não precisa esperar o outro. O Pix só vem como `null` de propósito se nem o QR local nem o fallback de texto
// do OCR acharem nada -- o restante dos campos (valor/vencimento/linha digitável) não bloqueia nem é bloqueado pelo resultado do Pix.
// `cabecalho` traz o que o OCR leu MESMO quando não há Pix (para o relatório mostrar o Código/vencimento de um PDF "sem Pix").
export async function extrairDadosPixCompleto(
  arquivo: File | Blob,
  nomeArquivo = "boleto.pdf",
): Promise<{ dados: DadosPix | null; cabecalho: LeituraCabecalho | null }> {
  if (typeof document === "undefined") {
    console.warn("[pixWorkerClient] chamado fora do navegador (SSR?) -- ignorando.");
    return { dados: null, cabecalho: null };
  }

  const [pixLocal, camposOcr] = await Promise.all([
    extrairPixLocal(arquivo).catch((err) => {
      console.error("[pixWorkerClient] falha na extração local do Pix:", (err as Error).message);
      return null;
    }),
    extrairCamposOcr(arquivo, nomeArquivo),
  ]);

  const cabecalho: LeituraCabecalho | null = camposOcr
    ? { codigo: camposOcr.codigo, vencimento: camposOcr.vencimento, valor: camposOcr.valor, nome: camposOcr.nome, motivo: camposOcr.motivoLeitura }
    : null;
  const pixCopiaCola = pixLocal?.pixCopiaCola ?? camposOcr?.pixCopiaColaTexto ?? null;
  if (!pixCopiaCola) return { dados: null, cabecalho };

  return {
    cabecalho,
    dados: {
      pixCopiaCola,
      valor: camposOcr?.valor ?? null,
      vencimento: camposOcr?.vencimento ?? null,
      linhaDigitavel: camposOcr?.linhaDigitavel ?? null,
      codigo: camposOcr?.codigo ?? null,
      nome: camposOcr?.nome ?? null,
      cpf: camposOcr?.cpf ?? null,
      leituraMotivo: camposOcr?.motivoLeitura ?? (camposOcr ? null : "codigo_e_vencimento_nao_lidos;leitura_falhou"),
    },
  };
}

export async function extrairDadosPix(arquivo: File | Blob, nomeArquivo = "boleto.pdf"): Promise<DadosPix | null> {
  return (await extrairDadosPixCompleto(arquivo, nomeArquivo)).dados;
}

// Mantido por compatibilidade com código/telemetria antigo que ainda possa
// importar pelo nome anterior -- prefira `extrairDadosPix` em código novo.
export const extrairDadosPixViaWorker = extrairDadosPix;

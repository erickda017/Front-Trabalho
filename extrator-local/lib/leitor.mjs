// Lê UM PDF por inteiro, igual ao navegador: Pix (QR) + Código/vencimento/valor/nome (texto embutido -> OCR local).
// Usa o MESMO código do site (src/lib/camposBoleto.ts, ocrLocal.ts) -- a leitura é idêntica, só que sem os limites da aba do navegador.
// Cada thread do extrator tem a sua instância deste módulo (pdfjs + canvas + 2 leitores Tesseract).
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorker, PSM } from "tesseract.js";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";
import { extrairCamposDoBoleto } from "../../src/lib/camposBoleto.ts";
import { encerrarOcrLocal } from "../../src/lib/ocrLocal.ts";
import { extrairPixDoDocumento } from "./pixQr.mjs";

const aqui = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const raizDados = process.env.EXTRATOR_DADOS || join(aqui, "..", "dados");

function pastaIdioma() {
  const pacote = dirname(require.resolve("@tesseract.js-data/por/package.json"));
  const pasta = join(pacote, "4.0.0_best_int");
  if (!existsSync(join(pasta, "por.traineddata.gz"))) throw new Error(`Modelo de português do OCR não encontrado em ${pasta} (rode "npm install" nesta pasta).`);
  return pasta;
}

const fabrica = {
  create: (w, h) => {
    const canvas = createCanvas(w, h);
    return { canvas, context: canvas.getContext("2d") };
  },
  reset: (c, w, h) => {
    c.canvas.width = w;
    c.canvas.height = h;
  },
  destroy: (c) => {
    c.canvas.width = 0;
    c.canvas.height = 0;
  },
};

const ambiente = async () => ({
  criarCanvas: (w, h) => createCanvas(w, h),
  paraImagem: (c) => c.toBuffer("image/png"),
  criarWorkerTesseract: () => createWorker("por", 1, { langPath: pastaIdioma(), cachePath: join(raizDados, "cache-tesseract"), logger: () => {} }),
  PSM: { AUTO: PSM.AUTO, SPARSE_TEXT: PSM.SPARSE_TEXT, SINGLE_LINE: PSM.SINGLE_LINE },
  maxParalelo: 1, // cada thread lê 1 PDF por vez; o paralelismo vem de ter várias threads
});

/** bytes: Uint8Array do PDF. Devolve o mesmo formato que o site grava (DadosPix) + diagnóstico. */
export async function lerPdf(bytes, nomeArquivo) {
  const t0 = Date.now();
  let doc = null;
  try {
    doc = await pdfjs.getDocument({ data: bytes.slice(), canvasFactory: fabrica, useSystemFonts: true, isEvalSupported: false }).promise;
    const [pix, campos] = await Promise.all([
      extrairPixDoDocumento(doc, (w, h) => createCanvas(w, h)).catch((e) => ({ erro: e.message })),
      extrairCamposDoBoleto(doc, nomeArquivo, { chamarWorker: async () => null, ambienteOcr: ambiente, modoWorker: "desligado" }),
    ]);
    const c = campos.campos;
    return {
      ok: true,
      pixCopiaCola: pix?.pixCopiaCola ?? c?.pixCopiaColaTexto ?? null,
      pixPagina: pix?.pagina ?? null,
      valor: c?.valor ?? null,
      vencimento: c?.vencimento ?? null,
      linhaDigitavel: c?.linhaDigitavel ?? null,
      codigo: c?.codigo ?? null,
      nome: c?.nome ?? null,
      cpf: c?.cpf ?? null,
      leituraMotivo: campos.motivo ?? null,
      paginas: doc.numPages,
      ms: Date.now() - t0,
    };
  } catch (err) {
    return { ok: false, erro: String(err?.message || err).slice(0, 300), ms: Date.now() - t0 };
  } finally {
    try {
      await doc?.destroy();
    } catch {
      /* noop */
    }
  }
}

export const encerrarLeitor = () => encerrarOcrLocal();

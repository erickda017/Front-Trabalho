// Valida a leitura do cabeçalho (Código + vencimento) com PDFs REAIS, usando o MESMO pipeline do navegador (camposBoleto + OCR local)
// em Node, SEM o Worker externo. Compara com `esperado.json` da pasta (valores conferidos a olho nos PDFs).
//
//   node --experimental-strip-types scripts/validar-leitura-pdfs.ts [pasta] [--so-pdf=trecho]
//
// Padrão: testes/pdfs. Precisa de pdfjs-dist (build legacy) e @napi-rs/canvas: usa os do backend (Backend-Trabalho/node_modules,
// ou BACKEND_NODE_MODULES). Sai com código 1 se algum PDF sair ERRADO (pior que não ler) ou faltando.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorker, PSM } from "tesseract.js";
import { extrairCamposDoBoleto } from "../src/lib/camposBoleto.ts";
import { encerrarOcrLocal } from "../src/lib/ocrLocal.ts";

const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = resolve(aqui, "..");
const args = process.argv.slice(2);
const pasta = resolve(args.find((a) => !a.startsWith("--")) ?? join(raiz, "testes", "pdfs"));
const filtro = args.find((a) => a.startsWith("--so-pdf="))?.slice(9);
const nm = process.env["BACKEND_NODE_MODULES"] ?? resolve(raiz, "..", "Backend-Trabalho", "node_modules");
if (!existsSync(nm)) throw new Error(`node_modules do backend não encontrado em ${nm} (defina BACKEND_NODE_MODULES)`);

const pdfjs: any = await import(`${nm}/pdfjs-dist/legacy/build/pdf.mjs`);
const { createCanvas }: any = await import(`${nm}/@napi-rs/canvas/index.js`);
const fabrica = {
  create: (w: number, h: number) => {
    const canvas = createCanvas(w, h);
    return { canvas, context: canvas.getContext("2d") };
  },
  reset: (c: any, w: number, h: number) => {
    c.canvas.width = w;
    c.canvas.height = h;
  },
  destroy: (c: any) => {
    c.canvas.width = 0;
    c.canvas.height = 0;
  },
};
const ambiente = async () => ({
  criarCanvas: (w: number, h: number) => createCanvas(w, h),
  paraImagem: (c: any) => c.toBuffer("image/png"),
  criarWorkerTesseract: () =>
    createWorker("por", 1, { langPath: join(raiz, "public", "tesseract", "lang"), cachePath: join(raiz, "node_modules", ".cache", "tesseract"), logger: () => {} }),
  PSM: { AUTO: PSM.AUTO, SPARSE_TEXT: PSM.SPARSE_TEXT, SINGLE_LINE: PSM.SINGLE_LINE },
});

const esperadoPath = join(pasta, "esperado.json");
const esperado: Record<string, { codigo?: string; vencimento?: string }> = existsSync(esperadoPath) ? JSON.parse(readFileSync(esperadoPath, "utf8")) : {};
const arquivos = readdirSync(pasta).filter((f) => f.toLowerCase().endsWith(".pdf") && (!filtro || f.includes(filtro)));

let certos = 0, errados = 0, faltando = 0;
for (const f of arquivos) {
  const t0 = Date.now();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(join(pasta, f))), canvasFactory: fabrica, useSystemFonts: true, isEvalSupported: false }).promise;
  const r = await extrairCamposDoBoleto(doc, f, { chamarWorker: async () => null, ambienteOcr: ambiente as any, modoWorker: "desligado" });
  await doc.destroy();
  const esp = esperado[f];
  const c = r.campos?.codigo ?? null;
  const v = r.campos?.vencimento ?? null;
  const confere = (lido: string | null, ok?: string) => (!ok ? "?" : lido === ok ? "ok" : lido ? "ERRADO" : "faltou");
  const sc = confere(c, esp?.codigo), sv = confere(v, esp?.vencimento);
  for (const s of [sc, sv]) s === "ok" ? certos++ : s === "ERRADO" ? errados++ : s === "faltou" ? faltando++ : 0;
  console.log(`${f.padEnd(36)} código ${String(c).padEnd(14)} [${sc}]  venc ${String(v).padEnd(11)} [${sv}]  cpf ${r.campos?.cpf ?? "—"}  ${((Date.now() - t0) / 1000).toFixed(1)}s${r.motivo ? `  (${r.motivo})` : ""}`);
}
await encerrarOcrLocal();
console.log(`\n${arquivos.length} PDF(s): ${certos} campos certos, ${errados} ERRADOS, ${faltando} não lidos`);
process.exit(errados || faltando ? 1 : 0);

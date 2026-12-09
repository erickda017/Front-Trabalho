// Valida a leitura do cabeçalho (Código, vencimento, valor) com PDFs REAIS, usando o MESMO pipeline do navegador (camposBoleto +
// OCR local) em Node, SEM o Worker externo. Compara com os valores esperados (conferidos a olho nos PDFs).
//
//   node --experimental-strip-types scripts/validar-leitura-pdfs.ts [pasta | arquivo.zip] [--paralelo=N] [--so=trecho]
//
// - Pasta (padrão: testes/pdfs): PDFs + `esperado.json` na mesma pasta.
// - Zip: PDFs dentro do zip + `<nome-do-zip>.esperado.json` ao lado (zips com PDFs de clientes reais ficam FORA do git).
// - `esperado.json`: { "arquivo.pdf": { "codigo": "003/423559348", "vencimento": "10/11/2026", "valor": "58,25" } }
// - `--paralelo=N`: quantos PDFs são lidos ao mesmo tempo (o navegador usa 2). Padrão 1.
// Precisa de pdfjs-dist (build legacy) e @napi-rs/canvas: usa os do backend (Backend-Trabalho/node_modules, ou BACKEND_NODE_MODULES).
// Sai com código 1 se algum campo sair ERRADO (pior que não ler) ou se Código/vencimento faltarem (valor não lido é só aviso).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { createWorker, PSM } from "tesseract.js";
import { extrairCamposDoBoleto } from "../src/lib/camposBoleto.ts";
import { encerrarOcrLocal } from "../src/lib/ocrLocal.ts";

const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = resolve(aqui, "..");
const args = process.argv.slice(2);
const alvo = resolve(args.find((a) => !a.startsWith("--")) ?? join(raiz, "testes", "pdfs"));
const filtro = args.find((a) => a.startsWith("--so="))?.slice(5);
const paralelo = Math.max(1, Number(args.find((a) => a.startsWith("--paralelo="))?.slice(11) ?? 1));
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
  maxParalelo: paralelo,
});

type Esperado = Record<string, { codigo?: string; vencimento?: string; valor?: string }>;
let pdfs: Array<{ nome: string; bytes: Uint8Array }> = [];
let esperado: Esperado = {};
if (alvo.toLowerCase().endsWith(".zip")) {
  const zip = await JSZip.loadAsync(readFileSync(alvo));
  for (const [caminho, entrada] of Object.entries(zip.files)) {
    if (entrada.dir || !caminho.toLowerCase().endsWith(".pdf") || caminho.includes("__MACOSX")) continue;
    pdfs.push({ nome: basename(caminho), bytes: new Uint8Array(await entrada.async("uint8array")) });
  }
  const ep = alvo.replace(/\.zip$/i, ".esperado.json");
  if (existsSync(ep)) esperado = JSON.parse(readFileSync(ep, "utf8"));
} else {
  for (const f of readdirSync(alvo).filter((x) => x.toLowerCase().endsWith(".pdf"))) pdfs.push({ nome: f, bytes: new Uint8Array(readFileSync(join(alvo, f))) });
  const ep = join(alvo, "esperado.json");
  if (existsSync(ep)) esperado = JSON.parse(readFileSync(ep, "utf8"));
}
pdfs = pdfs.filter((p) => !filtro || p.nome.includes(filtro)).sort((a, b) => a.nome.localeCompare(b.nome));

const CAMPOS = ["codigo", "vencimento", "valor"] as const;
const placar = { ok: 0, ERRADO: 0, faltou: 0 };
let essencialFaltou = 0; // Código/vencimento não lidos (valor não lido é só aviso: a mensagem usa o valor do cadastro)
const linhas: string[] = new Array(pdfs.length).fill("");
const marca = (lido: string | null, ok?: string) => (ok === undefined ? "?" : lido === ok ? "ok" : lido ? "ERRADO" : "faltou");

async function ler(i: number) {
  const { nome, bytes } = pdfs[i]!;
  const t0 = Date.now();
  const doc = await pdfjs.getDocument({ data: bytes.slice(), canvasFactory: fabrica, useSystemFonts: true, isEvalSupported: false }).promise;
  const r = await extrairCamposDoBoleto(doc, nome, { chamarWorker: async () => null, ambienteOcr: ambiente as any, modoWorker: "desligado" });
  await doc.destroy();
  const lido = { codigo: r.campos?.codigo ?? null, vencimento: r.campos?.vencimento ?? null, valor: r.campos?.valor ?? null };
  const esp = esperado[nome];
  const partes = CAMPOS.map((c) => {
    const m = marca(lido[c], esp?.[c]);
    if (m === "ok" || m === "ERRADO" || m === "faltou") placar[m]++;
    if (m === "faltou" && c !== "valor") essencialFaltou++;
    return `${c}=${lido[c] ?? "—"}[${m}]`;
  });
  linhas[i] = `${nome.slice(0, 36).padEnd(36)} ${partes.join("  ")}  ${((Date.now() - t0) / 1000).toFixed(1)}s`;
}

(globalThis as any).__OCR_DEBUG__ = !!process.env['OCR_DEBUG'];
const inicio = Date.now();
let proximo = 0;
await Promise.all(Array.from({ length: Math.min(paralelo, pdfs.length) }, async () => {
  while (proximo < pdfs.length) await ler(proximo++);
}));
await encerrarOcrLocal();
console.log(linhas.join("\n"));
console.log(`\n${pdfs.length} PDF(s) em ${((Date.now() - inicio) / 1000).toFixed(1)}s (paralelo=${paralelo}): ${placar.ok} campos certos, ${placar.ERRADO} ERRADOS, ${placar.faltou} não lidos`);
process.exit(placar.ERRADO || essencialFaltou ? 1 : 0);

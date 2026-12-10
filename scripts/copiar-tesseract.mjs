// [2026-12] Copia os arquivos do OCR local (Tesseract.js) para public/tesseract/ -- o navegador passa a baixá-los DO PRÓPRIO SITE
// (Vercel) em vez do jsDelivr/CDN: leitura do PDF sem depender de serviço externo. Roda antes do build/dev; a pasta é gerada
// (gitignored). Falhar aqui não derruba o build: o código cai no CDN se os arquivos não existirem.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const raiz = join(dirname(fileURLToPath(import.meta.url)), "..");
const destino = join(raiz, "public", "tesseract");
const nm = join(raiz, "node_modules");

const copias = [
  [join(nm, "tesseract.js", "dist", "worker.min.js"), join(destino, "worker.min.js")],
  [join(nm, "@tesseract.js-data", "por", "4.0.0_best_int", "por.traineddata.gz"), join(destino, "lang", "por.traineddata.gz")],
];
const nucleo = join(nm, "tesseract.js-core");
if (existsSync(nucleo)) {
  for (const f of readdirSync(nucleo)) {
    // o OCR roda no modo LSTM (oem 1): o Tesseract.js escolhe entre as versões (SIMD / relaxed SIMD) conforme o navegador
    if (/^tesseract-core.*lstm\.wasm\.js$/.test(f)) copias.push([join(nucleo, f), join(destino, "core", f)]);
  }
}

let ok = 0;
for (const [de, para] of copias) {
  if (!existsSync(de)) {
    console.warn(`[tesseract] não encontrei ${de} (rode "npm install")`);
    continue;
  }
  mkdirSync(dirname(para), { recursive: true });
  cpSync(de, para);
  ok++;
}
// Também o modelo SEM compressão (por.traineddata): 2º caminho de carga no navegador, que não depende de como o servidor/CDN entrega
// um arquivo .gz (se ele mandar "Content-Encoding: gzip", o navegador já descomprime e o Tesseract tenta descomprimir de novo e trava).
const gz = join(destino, "lang", "por.traineddata.gz");
if (existsSync(gz)) {
  writeFileSync(join(destino, "lang", "por.traineddata"), gunzipSync(readFileSync(gz)));
  ok++;
}
console.log(`[tesseract] ${ok}/${copias.length + 1} arquivos em public/tesseract/`);

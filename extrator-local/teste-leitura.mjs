// Lê PDFs de uma pasta com N threads e mostra o que cada um deu (sem site, sem login). Uso: node --experimental-strip-types teste-leitura.mjs <pasta> [threads]
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";

const pasta = resolve(process.argv[2] ?? "../testes/pdfs");
const n = Number(process.argv[3] ?? 2);
const arquivos = readdirSync(pasta).filter((f) => f.toLowerCase().endsWith(".pdf")).sort();
const resultados = new Array(arquivos.length);
let proximo = 0;
const t0 = Date.now();
await Promise.all(Array.from({ length: Math.min(n, arquivos.length) }, () => new Promise((fim) => {
  const w = new Worker(new URL("./lib/thread.mjs", import.meta.url), { execArgv: process.execArgv });
  const puxar = () => {
    if (proximo >= arquivos.length) { w.postMessage({ tipo: "encerrar" }); return; }
    const i = proximo++;
    w.postMessage({ id: i, caminho: join(pasta, arquivos[i]), nome: arquivos[i] });
  };
  w.on("message", (m) => { if (m.tipo === "pronto") return puxar(); resultados[m.id] = m.resultado; puxar(); });
  w.on("exit", fim);
})));
arquivos.forEach((a, i) => {
  const r = resultados[i];
  console.log(`${a.slice(0, 34).padEnd(34)} cod=${r.codigo ?? "—"} venc=${r.vencimento ?? "—"} valor=${r.valor ?? "—"} pix=${r.pixCopiaCola ? "sim" : "NÃO"} ${r.erro ? "ERRO " + r.erro : ""} ${(r.ms / 1000).toFixed(1)}s`);
});
console.log(`${arquivos.length} PDFs em ${((Date.now() - t0) / 1000).toFixed(1)}s com ${n} thread(s); Pix: ${resultados.filter((r) => r.pixCopiaCola).length}/${arquivos.length}`);

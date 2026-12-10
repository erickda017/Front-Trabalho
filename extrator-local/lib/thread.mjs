// Thread de leitura: recebe { id, caminho, nome } do servidor, devolve o resultado de lerPdf. Uma por núcleo "útil".
import { parentPort } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { encerrarLeitor, lerPdf } from "./leitor.mjs";

parentPort.on("message", async (msg) => {
  if (msg.tipo === "encerrar") {
    await encerrarLeitor().catch(() => {});
    process.exit(0);
  }
  try {
    const bytes = new Uint8Array(await readFile(msg.caminho));
    parentPort.postMessage({ id: msg.id, resultado: await lerPdf(bytes, msg.nome) });
  } catch (err) {
    parentPort.postMessage({ id: msg.id, resultado: { ok: false, erro: String(err?.message || err).slice(0, 300), ms: 0 } });
  }
});
parentPort.postMessage({ tipo: "pronto" });

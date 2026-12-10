import assert from "node:assert/strict";
import { contarLote, estimarRitmo, filtrarLote, loteParaCsv, novoItemLote, processarComPool, type ItemLote } from "./loteExtracao.ts";

const mk = (id: number, p: Partial<ItemLote>): ItemLote => ({ ...novoItemLote(id, `a${id}.pdf`, 1000), ...p });
const itens = [
  mk(0, { situacao: "salvo", pix: true, codigo: "003/1", vencimento: "10/11/2026", valor: "58,25", cliente: "Fulano" }),
  mk(1, { situacao: "salvo_sem_cliente", pix: true, codigo: "003/2", vencimento: null }),
  mk(2, { situacao: "sem_pix" }),
  mk(3, { situacao: "falha", detalhe: 'erro "x"; y' }),
  mk(4, { situacao: "lendo" }),
  mk(5, { situacao: "fila" }),
];
const c = contarLote(itens);
assert.deepEqual([c.total, c.concluidos, c.salvos, c.semCliente, c.semPix, c.falhas, c.comPix, c.comCodigo, c.comVencimento, c.comValor, c.atencao], [6, 4, 1, 1, 1, 1, 2, 2, 1, 1, 1]);
assert.deepEqual(filtrarLote(itens, "atencao").map((i) => i.id), [1]);
assert.deepEqual(filtrarLote(itens, "problemas").map((i) => i.id), [1, 2, 3]);
assert.deepEqual(filtrarLote(itens, "falha").map((i) => i.id), [3]);
assert.deepEqual(filtrarLote(itens, "todos", "fulano").map((i) => i.id), [0]);
const csv = loteParaCsv(itens);
assert.ok(csv.startsWith("﻿arquivo;situacao"));
assert.match(csv, /"erro ""x""; y"/, "aspas escapadas");
assert.equal(csv.split("\r\n").length, 7);
assert.deepEqual(estimarRitmo(1, 10, 0, 100000), { porMin: 0, restanteSeg: 0 }, "cedo demais");
const r = estimarRitmo(30, 90, 1000, 61000); // 30 em 60s = 30/min; faltam 60 => 120s
assert.equal(Math.round(r.porMin), 30);
assert.equal(r.restanteSeg, 120);

// pool contínuo: nunca passa da concorrência; processa todos; erro de um item não para os outros; sem espera por "pacote"
{
  let ativos = 0, pico = 0;
  const feitos: number[] = [];
  const duracoes = [50, 5, 5, 5, 5, 5, 5, 5, 5, 5]; // o 1º é lento: os outros 2 trabalhadores NÃO esperam por ele
  const t0 = Date.now();
  await processarComPool(duracoes.map((_, i) => i), 3, async (i) => {
    ativos++; pico = Math.max(pico, ativos);
    await new Promise((ok) => setTimeout(ok, duracoes[i]));
    ativos--;
    if (i === 4) throw new Error("falha isolada");
    feitos.push(i);
  });
  assert.equal(pico, 3);
  assert.equal(feitos.length, 9, "o item 4 falhou, os outros 9 terminaram");
  assert.ok(Date.now() - t0 < 120, "sem barreira por pacote");
}
{
  let n = 0;
  await processarComPool([1, 2, 3, 4, 5], 2, async () => { n++; }, () => n >= 2);
  assert.ok(n >= 2 && n <= 3, "parar() interrompe a fila");
}
console.log("loteExtracao: ok");

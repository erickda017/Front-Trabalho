import assert from "node:assert/strict";
import { casarClientePorArquivo, criarCasadorPorArquivo } from "./clienteMatch.ts";

const nomes = ["João Silva", "Maria da Conceição", "Ana", "Ana Paula Souza", "Ana Paula Souza", "SONIA AMARAL DE ALMEIDA", "José", "Carlos Eduardo", "Carlos", "X", ""];
const clientes = nomes.map((nome, i) => ({ id: String(i), nome })) as any[];
const arquivos = ["joao_silva.pdf", "JOÃO SILVA.pdf", "joao-silva-fatura-agosto.pdf", "Maria da Conceicao.pdf", "ana.pdf", "ana paula souza.pdf", "SONIA AMARAL DE ALMEIDA.pdf", "sonia.pdf", "jose.pdf", "carlos.pdf", "carlos eduardo.pdf", "x.pdf", "desconhecido.pdf", ".pdf", "fatura 123.pdf", "Silva.pdf"];
const casar = criarCasadorPorArquivo(clientes);
for (const a of arquivos) assert.equal(casar(a)?.id ?? null, casarClientePorArquivo(a, clientes)?.id ?? null, `diverge em ${a}`);
assert.equal(casar("ana paula souza.pdf"), null, "dois clientes com o mesmo nome: não casa");
assert.equal(casar("SONIA AMARAL DE ALMEIDA.pdf")?.id, "5");
console.log("clienteMatch: ok");

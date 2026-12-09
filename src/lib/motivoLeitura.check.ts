import assert from "node:assert/strict";
import { descreverMotivoLeitura } from "./motivoLeitura.ts";
assert.equal(descreverMotivoLeitura(null), null);
assert.equal(descreverMotivoLeitura("vencimento_nao_lido"), "Vencimento não lido");
assert.equal(
  descreverMotivoLeitura("vencimento_nao_lido;ocr_local_indisponivel;worker_falhou"),
  "Vencimento não lido — o leitor do navegador não carregou; o Worker externo falhou",
);
assert.equal(descreverMotivoLeitura("algo_novo"), "algo_novo", "motivo desconhecido aparece como está");
console.log("motivoLeitura: ok");

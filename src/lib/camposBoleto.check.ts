// Self-check (sem framework): node --experimental-strip-types src/lib/camposBoleto.check.ts
// [2026-12] Ordem texto -> OCR LOCAL (sem Worker externo, aposentado), junção POR CAMPO e motivo da falha, com dependências falsas.
// A validação com PDFs reais (OCR local: Código e vencimento 100% certos, 0 errados) está no CONTEXTO.md.
import assert from "node:assert/strict";
import { detalheCurto, extrairCamposDoBoleto, motivoDaLeitura } from "./camposBoleto.ts";

const docFalso = (numPages: number) => ({
  numPages,
  // PDF "imagem": sem texto embutido.
  getPage: async () => ({
    getViewport: () => ({ width: 600, height: 800 }),
    getTextContent: async () => ({ items: [] }),
    cleanup() {},
  }),
});
const amb = async () => ({}) as any;

// 1. OCR local acha tudo.
{
  const r = await extrairCamposDoBoleto(docFalso(1), "a.pdf", {
    ambienteOcr: amb,
    lerCabecalhoOcr: async () => ({ codigo: "003/422726135", vencimento: "10/11/2026", nome: "FULANO DE TAL" }),
  });
  assert.equal(r.fonteCodigo, "ocr_local");
  assert.equal(r.fontes.vencimento, "ocr_local");
  assert.equal(r.campos?.vencimento, "10/11/2026");
  assert.equal(r.motivo, null);
}

// 2. OCR acha o Código mas NÃO o vencimento (caso da Sônia): o motivo diz exatamente o que faltou -- e nada é inventado.
{
  const r = await extrairCamposDoBoleto(docFalso(1), "sonia.pdf", {
    ambienteOcr: amb,
    lerCabecalhoOcr: async () => ({ codigo: "010/022067040", vencimento: null, nome: null }),
  });
  assert.equal(r.campos?.codigo, "010/022067040");
  assert.equal(r.campos?.vencimento, null);
  assert.equal(r.motivo, "vencimento_nao_lido");
}

// 3. OCR não carregou: o motivo leva o ERRO REAL (aparece na tela de Pix para o operador/suporte).
{
  const r = await extrairCamposDoBoleto(docFalso(1), "b.pdf", {
    ambienteOcr: async () => {
      throw new Error("Failed to fetch");
    },
  });
  assert.equal(r.ocrIndisponivel, true);
  assert.equal(r.ocrErro, "Failed to fetch");
  assert.equal(r.campos, null);
  assert.equal(r.motivo, "codigo_e_vencimento_nao_lidos;ocr_local_indisponivel:failed_to_fetch");
  assert.match(r.motivo!, /^[a-z0-9_;:]{1,160}$/, "cabe no que o backend aceita gravar");
}

// 4. OCR devolve nada -> campos null e motivo simples.
{
  const r = await extrairCamposDoBoleto(docFalso(2), "c.pdf", { ambienteOcr: amb, lerCabecalhoOcr: async () => null });
  assert.equal(r.campos, null);
  assert.equal(r.motivo, "codigo_e_vencimento_nao_lidos");
}

// 5. Folheto da página 1 com valores-EXEMPLO: Código "000/000000000" e vencimento "XX/XX/XXXX" nunca contam como lidos.
{
  const r = await extrairCamposDoBoleto(docFalso(1), "h.pdf", {
    ambienteOcr: amb,
    lerCabecalhoOcr: async () => ({ codigo: "000/000000000", vencimento: "XX/XX/XXXX", nome: null, cpf: "29349758865" }),
  });
  assert.equal(r.campos?.codigo, null);
  assert.equal(r.campos?.vencimento, null);
  assert.equal(r.campos?.cpf, "29349758865");
  assert.equal(r.motivo, "codigo_e_vencimento_nao_lidos");
}

// motivoDaLeitura / detalheCurto diretos
assert.equal(motivoDaLeitura({ codigo: "1", vencimento: "x" } as any, { ocrIndisponivel: true }), null);
assert.equal(motivoDaLeitura({ codigo: null, vencimento: "x" } as any, { ocrIndisponivel: false }), "codigo_nao_lido");
assert.equal(detalheCurto(new Error("Falha ao carregar: módulo/idioma (404)")), "falha_ao_carregar_modulo_idioma_404");
assert.ok(motivoDaLeitura({ codigo: null, vencimento: null } as any, { ocrIndisponivel: true, ocrErro: "x".repeat(500) })!.length <= 160, "motivo nunca passa do limite do backend");
console.log("camposBoleto: ok");

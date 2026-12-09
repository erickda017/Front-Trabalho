// Self-check (sem framework): node --experimental-strip-types src/lib/camposBoleto.check.ts
// [2026-12] Ordem texto -> OCR LOCAL -> Worker (reserva), junção POR CAMPO e motivo da falha, com dependências falsas.
// A validação com os 95 PDFs reais (OCR local: 95/95 Códigos, 92/95 vencimentos, 0 errados) está no CONTEXTO.md.
import assert from "node:assert/strict";
import { extrairCamposDoBoleto, motivoDaLeitura, type RespostaWorkerBruta } from "./camposBoleto.ts";

const docFalso = (numPages: number) => ({
  numPages,
  // PDF "imagem": sem texto embutido.
  getPage: async () => ({
    getViewport: () => ({ width: 600, height: 800 }),
    getTextContent: async () => ({ items: [] }),
    cleanup() {},
  }),
});
const ok = (codigo: string | null, vencimento: string | null = "10/10/2026", extra: Record<string, unknown> = {}): RespostaWorkerBruta => ({
  status: 200,
  json: { success: true, data: { codigo, vencimento, nome: "FULANO", ...extra } },
});
const semTesseract = async () => {
  throw new Error("sem tesseract no teste");
};
const naoDevia = async () => {
  throw new Error("o Worker não devia ser chamado");
};

// 1. OCR local acha tudo -> o Worker NUNCA é chamado (sem dependência externa).
{
  const r = await extrairCamposDoBoleto(docFalso(1), "a.pdf", {
    chamarWorker: naoDevia,
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: async () => ({ codigo: "003/422726135", vencimento: "10/11/2026", nome: "FULANO DE TAL" }),
    esperar: async () => {},
  });
  assert.equal(r.fonteCodigo, "ocr_local");
  assert.equal(r.fontes.vencimento, "ocr_local");
  assert.equal(r.campos?.vencimento, "10/11/2026");
  assert.equal(r.motivo, null);
}

// 2. CASO DA SÔNIA: OCR local acha o Código mas NÃO o vencimento -> o Worker completa SÓ o vencimento;
//    o Código já lido nunca é sobrescrito (mesmo que o Worker leia outro).
{
  let chamadas = 0;
  const r = await extrairCamposDoBoleto(docFalso(1), "sonia.pdf", {
    chamarWorker: async () => (chamadas++, ok("999/000000001", "10/11/2026")),
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: async () => ({ codigo: "010/022067040", vencimento: null, nome: null }),
    esperar: async () => {},
  });
  assert.equal(chamadas, 1);
  assert.equal(r.campos?.codigo, "010/022067040", "campo já lido não é sobrescrito");
  assert.equal(r.fontes.codigo, "ocr_local");
  assert.equal(r.campos?.vencimento, "10/11/2026");
  assert.equal(r.fontes.vencimento, "worker");
  assert.equal(r.motivo, null);
}

// 3. Worker acha Código SEM vencimento e nada mais responde -> NÃO para no Código: motivo explica o que faltou.
{
  const r = await extrairCamposDoBoleto(docFalso(1), "b.pdf", {
    chamarWorker: async () => ok("010/022067040", null),
    ambienteOcr: semTesseract,
    esperar: async () => {},
  });
  assert.equal(r.campos?.codigo, "010/022067040");
  assert.equal(r.campos?.vencimento, null);
  assert.equal(r.ocrIndisponivel, true);
  assert.equal(r.motivo, "vencimento_nao_lido;ocr_local_indisponivel");
}

// 4. OCR local indisponível + Worker 429 sempre: 3 tentativas por página (2 páginas), motivo completo.
{
  let n = 0;
  const r = await extrairCamposDoBoleto(docFalso(2), "c.pdf", {
    chamarWorker: async () => (n++, { status: 429, json: { success: false } }),
    ambienteOcr: semTesseract,
    esperar: async () => {},
  });
  assert.equal(n, 6);
  assert.equal(r.workerFalhou, true);
  assert.equal(r.campos, null);
  assert.equal(r.motivo, "codigo_e_vencimento_nao_lidos;ocr_local_indisponivel;worker_falhou");
}

// 5. Rede cai 2x e volta -> 3 tentativas (só chega no Worker porque o OCR local não achou).
{
  let n = 0;
  const r = await extrairCamposDoBoleto(docFalso(1), "d.pdf", {
    chamarWorker: async () => (++n < 3 ? { status: "rede", json: null } : ok("010/022067040")),
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: async () => null,
    esperar: async () => {},
  });
  assert.equal(n, 3);
  assert.equal(r.fonteCodigo, "worker");
  assert.equal(r.motivo, null);
}

// 6. Worker sem Código na pág. 1 e com na 2 -> junta os campos das duas páginas.
{
  const r = await extrairCamposDoBoleto(docFalso(2), "e.pdf", {
    chamarWorker: async (_d, p) => (p === 1 ? ok(null, "10/10/2026") : ok("747/001107370", null)),
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: async () => null,
    esperar: async () => {},
  });
  assert.equal(r.campos?.codigo, "747/001107370");
  assert.equal(r.campos?.vencimento, "10/10/2026");
}

// 7. Modo "desligado": Worker nunca é chamado, mesmo sem nada lido.
{
  const r = await extrairCamposDoBoleto(docFalso(1), "f.pdf", {
    chamarWorker: naoDevia,
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: async () => null,
    modoWorker: "desligado",
    esperar: async () => {},
  });
  assert.equal(r.campos, null);
  assert.equal(r.motivo, "codigo_e_vencimento_nao_lidos");
}

// 8. Modo "reserva" (padrão): com Código e vencimento lidos pelo OCR local, valor/linha digitável NÃO chamam o Worker;
//    no modo "complemento" chamam (1 tentativa) e completam sem mexer no que já estava lido.
{
  const lido = async () => ({ codigo: "010/022067040", vencimento: "10/11/2026", nome: null });
  const reserva = await extrairCamposDoBoleto(docFalso(1), "g.pdf", {
    chamarWorker: naoDevia,
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: lido,
    esperar: async () => {},
  });
  assert.equal(reserva.campos?.valor, null);
  let n = 0;
  const comp = await extrairCamposDoBoleto(docFalso(1), "g.pdf", {
    chamarWorker: async () => (n++, ok("999/1", "01/01/2030", { valor: "89,90", linhaDigitavel: "23793381286008267713966000063307984340000008990" })),
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: lido,
    modoWorker: "complemento",
    esperar: async () => {},
  });
  assert.equal(n, 1);
  assert.equal(comp.campos?.valor, "89,90");
  assert.equal(comp.campos?.codigo, "010/022067040", "Código lido localmente não é trocado");
  assert.equal(comp.campos?.vencimento, "10/11/2026", "vencimento lido localmente não é trocado");
}

// 9. Folheto da página 1 com valores-EXEMPLO: Código "000/000000000" e vencimento "XX/XX/XXXX" nunca contam como lidos.
{
  const r = await extrairCamposDoBoleto(docFalso(1), "h.pdf", {
    chamarWorker: async () => ok("000/000000000", "XX/XX/XXXX"),
    ambienteOcr: async () => ({}) as any,
    lerCabecalhoOcr: async () => ({ codigo: "000/000000000", vencimento: "10/11/2026", nome: null, cpf: "29349758865" }),
    esperar: async () => {},
  });
  assert.equal(r.campos?.codigo, null);
  assert.equal(r.campos?.vencimento, "10/11/2026");
  assert.equal(r.campos?.cpf, "29349758865");
  assert.equal(r.motivo, "codigo_nao_lido;worker_falhou".replace(";worker_falhou", ""));
}

// motivoDaLeitura direto
assert.equal(motivoDaLeitura({ codigo: "1", vencimento: "x" } as any, { ocrIndisponivel: false, workerFalhou: true }), null);
assert.equal(motivoDaLeitura({ codigo: null, vencimento: "x" } as any, { ocrIndisponivel: false, workerFalhou: false }), "codigo_nao_lido");
console.log("camposBoleto: ok");

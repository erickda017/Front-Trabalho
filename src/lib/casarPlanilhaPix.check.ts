// Self-check do casamento da planilha do supervisor (sem framework):
//   node --experimental-strip-types src/lib/casarPlanilhaPix.check.ts
import * as XLSX from "xlsx";
import assert from "node:assert/strict";
import { chaveOs, cpfBate, mesAnteriorIso, nomeBate, preencherPixNoWorkbook } from "./casarPlanilhaPix.ts";

assert.equal(chaveOs("010/022067040"), "22067040");
assert.equal(chaveOs("22067040"), "22067040");
assert.equal(chaveOs(22067040), "22067040");
assert.ok(
  nomeBate("Danubia Petronilio da Silva", { nome: null, arquivo: "DANUBIA PETRONILIO.pdf" }),
);
assert.ok(
  !nomeBate("LUCAS ALISON DA SILVA", {
    nome: "JOSE CARLOS PEREIRA",
    arquivo: "JOSE CARLOS PEREIRA.pdf",
  }),
);

const ws = XLSX.utils.aoa_to_sheet([
  ["OS", "CLIENTE", "VENCIMENTO", "OBS"],
  ["22067040", "MARIA SOUZA", "10/08/2026", "casa"],
  ["22067040", "MARIA SOUZA", "10/09/2026", "vencimento diferente"],
  ["111", "JOAO", "10/08/2026", "sem extração"],
  ["333", "PEDRO LIMA", 46244, "data serial do Excel (10/08/2026)"],
]);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, "Setembro");

const r = preencherPixNoWorkbook(wb, [
  {
    arquivo: "x.pdf",
    nome: "MARIA SOUZA",
    codigo: "010/022067040",
    vencimento: "10/08/2026",
    pix_code: "PIX-MARIA",
  },
  {
    arquivo: "PEDRO LIMA.pdf",
    nome: null,
    codigo: "722/000000333",
    vencimento: "10/08/2026",
    pix_code: "PIX-PEDRO",
  },
]);
const col = (c: string) =>
  XLSX.utils.sheet_to_json<string[]>(ws, { header: 1, defval: "" }).map((l) => l[4] ?? "")[
    Number(c)
  ];

assert.equal(col("0"), "COD PIX");
assert.equal(col("1"), "PIX-MARIA");
assert.equal(col("2"), "");
assert.equal(col("3"), "");
assert.equal(col("4"), "PIX-PEDRO");
const { escritas, detalhes, ...contagens } = r;
assert.deepEqual(contagens, {
  abas: ["Setembro"],
  puladas: [],
  linhas: 4,
  preenchidas: 2,
  jaTinhamPix: 0,
  semExtracao: 1,
  divergentes: 1,
  ocupadas: 0,
  extracoesRecebidas: 2,
  extracoesComOs: 2,
  colunasRedirecionadas: [],
});
// Log por linha: toda linha com OS tem status + motivo.
assert.deepEqual(
  detalhes.map((d) => [d.linha, d.status]),
  [
    [2, "preenchida"],
    [3, "divergente"],
    [4, "sem_extracao"],
    [5, "preenchida"],
  ],
);
assert.match(detalhes[1]!.motivo, /vencimento do PDF 2026-08-10/);
// Mesmas células que foram pro workbook vão pra lista aplicada no arquivo
// original (lib/xlsxPatch.ts); coluna nova herda estilo da vizinha.
assert.deepEqual(escritas, [
  { aba: "Setembro", r: 0, c: 4, valor: "COD PIX", estiloDe: { r: 0, c: 3 } },
  { aba: "Setembro", r: 1, c: 4, valor: "PIX-MARIA", estiloDe: { r: 1, c: 3 } },
  { aba: "Setembro", r: 4, c: 4, valor: "PIX-PEDRO", estiloDe: { r: 4, c: 3 } },
]);

// Cabeçalho na linha 3 (título em cima), apelidos ("Nº OS", "Nome do Cliente",
// "Dt. Venc.") e aba sem OS (tipo a PROC da planilha real) -> pulada com motivo.
const wb2 = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(
  wb2,
  XLSX.utils.aoa_to_sheet([
    ["RELATÓRIO DE PAGOS"],
    [],
    ["Nº OS", "Nome do Cliente", "Dt. Venc.", "Chave Pix"],
    ["010/022067040", "Maria Souza", "10/08/2026", ""],
  ]),
  "Com titulo",
);
XLSX.utils.book_append_sheet(
  wb2,
  XLSX.utils.aoa_to_sheet([
    ["VENDEDOR", "SUPERVISOR"],
    ["A", "B"],
  ]),
  "PROC",
);
const r2 = preencherPixNoWorkbook(wb2, [
  {
    arquivo: "x.pdf",
    nome: "MARIA SOUZA",
    codigo: "22067040",
    vencimento: "10/08/2026",
    pix_code: "PIX-MARIA",
  },
]);
assert.equal(wb2.Sheets["Com titulo"]!["D4"]?.v, "PIX-MARIA");
// Coluna Pix já existia: escreve sem copiar estilo (mantém o da própria célula).
assert.deepEqual(r2.escritas, [{ aba: "Com titulo", r: 3, c: 3, valor: "PIX-MARIA" }]);
assert.deepEqual(r2.abas, ["Com titulo"]);
assert.deepEqual(r2.puladas, [{ aba: "PROC", motivo: "sem coluna OS, CLIENTE (ou CPF), VENCIMENTO" }]);
// Caso real (aba Agosto): cabeçalho "COD PIX" mas a coluna guarda "PAGO
// 14-08". Antes: tudo contava como "já tinha Pix" e nada era preenchido.
// Agora: coluna não é sobrescrita, Pix vai pra uma COD PIX nova ao lado.
const wb3 = XLSX.utils.book_new();
const ws3 = XLSX.utils.aoa_to_sheet([
  ["OS", "CLIENTE", "VENCIMENTO", "COD PIX"],
  ["22067040", "MARIA SOUZA", "10/08/2026", "PAGO 14-08"],
  ["999", "ANA LIMA", "10/08/2026", "00020126PIXANTIGO"],
]);
XLSX.utils.book_append_sheet(wb3, ws3, "Agosto");
const r3 = preencherPixNoWorkbook(wb3, [
  {
    arquivo: "x.pdf",
    nome: "MARIA SOUZA",
    codigo: "22067040",
    vencimento: "10/08/2026",
    pix_code: "00020101PIX-MARIA",
  },
]);
assert.equal(ws3["D2"]?.v, "PAGO 14-08", "nunca sobrescreve o texto do usuário");
assert.equal(ws3["E1"]?.v, "COD PIX");
assert.equal(ws3["E2"]?.v, "00020101PIX-MARIA");
assert.deepEqual(r3.colunasRedirecionadas, [{ aba: "Agosto", de: "D", para: "E" }]);
assert.equal(r3.jaTinhamPix, 0);
assert.equal(r3.preenchidas, 1);
// Prioridade 2: OS + vencimento batem, nome do PDF diferente/não lido -> preenche.
// Mas com 2 PDFs de mesma OS + vencimento e Pix diferentes -> ambíguo, não preenche.
const wb4 = XLSX.utils.book_new();
const ws4 = XLSX.utils.aoa_to_sheet([
  ["OS", "CLIENTE", "VENCIMENTO"],
  ["500", "MARIA SOUZA", "10/08/2026"],
  ["600", "JOAO LIMA", "10/08/2026"],
]);
XLSX.utils.book_append_sheet(wb4, ws4, "Set");
const r4 = preencherPixNoWorkbook(wb4, [
  {
    arquivo: "boleto123.pdf",
    nome: null,
    codigo: "500",
    vencimento: "10/08/2026",
    pix_code: "00020101PIX-500",
  },
  {
    arquivo: "a.pdf",
    nome: "OUTRO",
    codigo: "600",
    vencimento: "10/08/2026",
    pix_code: "00020101PIX-A",
  },
  {
    arquivo: "b.pdf",
    nome: "OUTRO2",
    codigo: "600",
    vencimento: "10/08/2026",
    pix_code: "00020101PIX-B",
  },
]);
assert.equal(ws4["D2"]?.v, "00020101PIX-500");
assert.match(r4.detalhes[0]!.motivo, /^OS \+ vencimento --/);
assert.equal(ws4["D3"]?.v, undefined);
assert.match(r4.detalhes[1]!.motivo, /ambíguo/);
// 2ª rodada na mesma planilha (já com a COD PIX nova): reaproveita a coluna, não cria outra.
const wb5 = XLSX.utils.book_new();
const ws5 = XLSX.utils.aoa_to_sheet([
  ["OS", "CLIENTE", "VENCIMENTO", "COD PIX", "COD PIX"],
  ["22067040", "MARIA SOUZA", "10/08/2026", "PAGO 14-08", "00020101PIX-MARIA"],
  ["777", "JOSE LIMA", "10/08/2026", "PAGO 14-08", ""],
]);
XLSX.utils.book_append_sheet(wb5, ws5, "Agosto");
const r5 = preencherPixNoWorkbook(wb5, [
  { arquivo: "j.pdf", nome: "JOSE LIMA", codigo: "777", vencimento: "10/08/2026", pix_code: "00020101PIX-JOSE" },
]);
assert.equal(ws5["E3"]?.v, "00020101PIX-JOSE");
assert.equal(ws5["F1"], undefined, "não cria uma 3ª coluna");
assert.equal(r5.jaTinhamPix, 1);
// Cabeçalhos do formato novo da planilha mãe: NR_CONTRATO = OS, DAT_VENCIMENTO =
// VENCIMENTO, NOME DO CLIENTE; DAT_PRAZO (prazo != vencimento) é ignorada no casamento.
const wb6 = XLSX.utils.book_new();
const ws6 = XLSX.utils.aoa_to_sheet([
  ["NR_CONTRATO", "DT_INSTALACAO", "DAT_VENCIMENTO", "CPF", "NOME DO CLIENTE", "Valor ", "STATUS ENNY", "DAT_PRAZO", "", "PAGAR", "BKO FPD"],
  ["22067040", "01/07/2026", "10/08/2026", "000", "MARIA SOUZA", 100, "ok", "20/08/2026", "", "", ""],
  ["999", "01/07/2026", "10/08/2026", "000", "JOSE LIMA", 100, "ok", "10/08/2026", "", "", ""],
]);
XLSX.utils.book_append_sheet(wb6, ws6, "Novo formato");
const r6 = preencherPixNoWorkbook(wb6, [
  { arquivo: "m.pdf", nome: "MARIA SOUZA", codigo: "010/022067040", vencimento: "10/08/2026", pix_code: "00020101PIX-MARIA" },
]);
assert.deepEqual(r6.abas, ["Novo formato"]);
assert.equal(r6.preenchidas, 1);
assert.equal(ws6["L2"]?.v, "00020101PIX-MARIA", "COD PIX criada depois da última coluna");
assert.equal(ws6["L1"]?.v, "COD PIX");
assert.equal(ws6["L3"]?.v, undefined);
// NM_CONTRATO também vale como OS.
const wb7 = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb7, XLSX.utils.aoa_to_sheet([
  ["NM_CONTRATO", "DAT_VENCIMENTO", "NOME DO CLIENTE"],
  ["777", "10/08/2026", "JOSE LIMA"],
]), "NM");
const r7 = preencherPixNoWorkbook(wb7, [
  { arquivo: "j.pdf", nome: "JOSE LIMA", codigo: "777", vencimento: "10/08/2026", pix_code: "00020101PIX-JOSE" },
]);
assert.equal(r7.preenchidas, 1);

// ---- [2026-12] CPF no lugar do nome (planilha sem coluna de cliente), com dígitos faltando / máscara ----
assert.ok(cpfBate("41110136862", "411.101.368-62"), "iguais, só formatação");
assert.ok(cpfBate("1968029206", "01968029206"), "zero à esquerda comido pelo Excel");
assert.ok(cpfBate("0196802920", "01968029206"), "dígito final faltando");
assert.ok(cpfBate("019680206", "01968029206"), "dígito do meio faltando");
assert.ok(cpfBate("11196802920", "***.968.029-**"), "PDF mascarado (parte do CPF)");
assert.ok(!cpfBate("41110136862", "27707002865"), "CPFs diferentes");
assert.ok(!cpfBate("12345", "12345678901"), "poucos dígitos não bastam");
assert.ok(!cpfBate("", "12345678901") && !cpfBate("12345678901", null));

const wb8 = XLSX.utils.book_new();
const ws8 = XLSX.utils.aoa_to_sheet([
  ["OPERADORA", "NR_CONTRATO", "CPF", "DT_INSTALACAO", "DAT_VENCIMENTO2", "VALOR SPD", "OBSERVAÇÃO", "PIX"],
  ["CLARO FENIX", "1091785", "1968029206", "07/10/2026", "10/11/2026", "129.72", "", ""], // CPF sem o zero à esquerda
  ["CLARO FENIX", "1051818", "10674687906", "07/10/2026", "10/11/2026", "169.70", "", ""],
  ["CLARO FENIX", "777", "55555555555", "07/10/2026", "10/11/2026", "10", "", ""], // dois PDFs: o CPF desempata
  ["CLARO FENIX", "888", "66666666666", "07/10/2026", "10/11/2026", "10", "", ""], // dois PDFs, CPF não bate: ambíguo
]);
XLSX.utils.book_append_sheet(wb8, ws8, "PGT CLARO");
const r8 = preencherPixNoWorkbook(wb8, [
  { arquivo: "a.pdf", nome: null, codigo: "1091785", vencimento: "10/11/2026", pix_code: "00020101PIX-A", cpf: "019.680.292-06" },
  { arquivo: "b.pdf", nome: null, codigo: "1051818", vencimento: "10/11/2026", pix_code: "00020101PIX-B" }, // PDF sem CPF: OS + vencimento único
  { arquivo: "c1.pdf", nome: null, codigo: "777", vencimento: "10/11/2026", pix_code: "00020101PIX-C1", cpf: "***.111.111-**" },
  { arquivo: "c2.pdf", nome: null, codigo: "777", vencimento: "10/11/2026", pix_code: "00020101PIX-C2", cpf: "***.555.555-**" },
  { arquivo: "d1.pdf", nome: null, codigo: "888", vencimento: "10/11/2026", pix_code: "00020101PIX-D1", cpf: "***.111.111-**" },
  { arquivo: "d2.pdf", nome: null, codigo: "888", vencimento: "10/11/2026", pix_code: "00020101PIX-D2", cpf: "***.222.222-**" },
]);
assert.deepEqual(r8.abas, ["PGT CLARO"], "aba sem coluna de nome, mas com CPF, é processada");
assert.equal(ws8["H2"]?.v, "00020101PIX-A");
assert.equal(ws8["H3"]?.v, "00020101PIX-B");
assert.equal(ws8["H4"]?.v, "00020101PIX-C2", "CPF desempata PDFs de mesma OS + vencimento");
assert.ok(!ws8["H5"]?.v, "ambíguo continua vazio");
assert.equal(r8.preenchidas, 3);
assert.equal(r8.divergentes, 1);
assert.equal(r8.detalhes.find((d) => d.linha === 2)?.motivo.startsWith("OS + vencimento + CPF"), true);

// Cabeçalho antigo esquecido em cima do novo (aba "PGT" real): vale o de baixo, que está sobre os dados.
const wb9 = XLSX.utils.book_new();
const ws9 = XLSX.utils.aoa_to_sheet([
  ["OPERADORA", "DT_HAB", "OS", "CLIENTE", "CPF_CNPJ", "VENDEDOR", "EQUIPE", "VALOR", "VENCIMENTO", "COD PIX"],
  ["OPERADORA", "NR_CONTRATO", "CPF", "NOME DO CLIENTE", "DT_INSTALACAO", "MES", "DAT_VENCIMENTO", "VALOR", "DAT_PRAZO", "PIX"],
  ["CLARO BG", "1192392", "27707002865", "SANDRA VIEIRA DE LIMA", "14/10/2026", "10", "05/11/2026", "39.61", "05/12/2026", ""],
]);
XLSX.utils.book_append_sheet(wb9, ws9, "PGT");
const r9 = preencherPixNoWorkbook(wb9, [
  { arquivo: "SANDRA VIEIRA DE LIMA.pdf", nome: "SANDRA VIEIRA DE LIMA", codigo: "1192392", vencimento: "05/11/2026", pix_code: "00020101PIX-S" },
]);
assert.equal(r9.preenchidas, 1, "cabeçalho empilhado: usa a linha de baixo");
assert.equal(ws9["J3"]?.v, "00020101PIX-S");

// ---- [2026-12] Aba com VÁRIOS blocos, cada um com seu cabeçalho e colunas em outra ordem (aba "PGT" real) ----
const wb10 = XLSX.utils.book_new();
const ws10 = XLSX.utils.aoa_to_sheet([
  ["OPERADORA", "DT_HAB", "OS", "CLIENTE", "CPF_CNPJ", "VENCIMENTO", "COD PIX"], // cabeçalho antigo esquecido (linha 1)
  ["OPERADORA", "NR_CONTRATO", "CPF", "NOME DO CLIENTE", "DAT_VENCIMENTO", "PIX"], // bloco B (linhas 3-5)
  ["CLARO BG", "1192392", "27707002865", "SANDRA VIEIRA DE LIMA", "05/11/2026", ""],
  ["CLARO BG", "2000001", "11111111111", "ANA", "05/11/2026", "00020101JA-TINHA"],
  ["CLARO BG", "2000002", "22222222222", "BIA", "05/11/2026", "pago cli"], // anotação: não é sobrescrita, e não vira outra coluna
  ["CLARO BG", "2000003", "33333333333", "CIA", "05/11/2026", "00020101OUTRO1"],
  ["CLARO BG", "2000004", "44444444444", "DIA", "05/11/2026", "00020101OUTRO2"],
  [],
  ["Operadora", "DT_ATIVAÇÃO", "contrato", "CLIENTE", "VENCIMENTO", "Código PIX"], // bloco C (cabeçalho no meio da aba)
  ["DESKTOP", "27/10/2026", "3003539", "Suzanne Caetano da Silva", "08/11/2026", ""],
  ["DESKTOP", "27/10/2026", "3004221", "Michel Machado", "08/11/2026", "00020101DESK"],
]);
XLSX.utils.book_append_sheet(wb10, ws10, "PGT");
const r10 = preencherPixNoWorkbook(wb10, [
  { arquivo: "SANDRA VIEIRA DE LIMA.pdf", nome: "SANDRA VIEIRA DE LIMA", codigo: "1192392", vencimento: "05/11/2026", pix_code: "00020101PIX-S" },
  { arquivo: "Suzanne.pdf", nome: "Suzanne Caetano da Silva", codigo: "3003539", vencimento: "08/11/2026", pix_code: "00020101PIX-SUZ" },
  { arquivo: "x.pdf", nome: "ANA", codigo: "2000002", vencimento: "05/11/2026", pix_code: "00020101PIX-BIA" },
]);
assert.equal(ws10["F3"]?.v, "00020101PIX-S", "bloco B: coluna PIX (a maioria é Pix, 1 anotação não a desqualifica)");
assert.equal(ws10["F5"]?.v, "pago cli", "anotação preservada");
assert.equal(ws10["F10"]?.v, "00020101PIX-SUZ", "bloco C: lido com o PRÓPRIO cabeçalho (contrato na coluna C), Pix na coluna F");
assert.equal(ws10["F11"]?.v, "00020101DESK");
assert.equal(r10.escritas.filter((e) => e.valor === "COD PIX").length, 0, "não criou coluna nova");
assert.equal(r10.detalhes.find((d) => d.linha === 10)?.os, "3003539");
assert.equal(r10.detalhes.find((d) => d.linha === 10)?.status, "preenchida");
assert.equal(r10.detalhes.find((d) => d.linha === 5)?.status, "ocupada");
assert.equal(r10.preenchidas, 2);
assert.equal(r10.linhas, 7);

// ---- [2026-12] Linha SPD: a fatura em cobrança é a do mês anterior ao vencimento da planilha; PDF sem vencimento lido ----
assert.equal(mesAnteriorIso("2026-11-10"), "2026-10-10");
assert.equal(mesAnteriorIso("2026-01-31"), "2025-12-31");
assert.equal(mesAnteriorIso("2026-03-31"), "2026-02-28", "dia 31 vira o último dia do mês anterior");
const wb11 = XLSX.utils.book_new();
const ws11 = XLSX.utils.aoa_to_sheet([
  ["NR_CONTRATO", "CPF", "DAT_VENCIMENTO2", "SAFRA", "PIX"],
  ["100", "11111111111", "10/11/2026", "SPD", ""], // PDF do mês anterior: casa (SPD)
  ["101", "22222222222", "10/11/2026", "FPD", ""], // FPD: mês anterior NÃO casa
  ["102", "33333333333", "10/11/2026", "SPD", ""], // exato tem prioridade sobre o mês anterior
  ["103", "44444444444", "10/11/2026", "SPD", ""], // PDF sem vencimento lido + CPF bate
  ["104", "55555555555", "10/11/2026", "SPD", ""], // PDF sem vencimento lido, sem nada que confirme: não casa
]);
XLSX.utils.book_append_sheet(wb11, ws11, "SPD");
const r11 = preencherPixNoWorkbook(wb11, [
  { arquivo: "a.pdf", nome: null, codigo: "100", vencimento: "10/10/2026", pix_code: "00020101ANT" },
  { arquivo: "b.pdf", nome: null, codigo: "101", vencimento: "10/10/2026", pix_code: "00020101FPD" },
  { arquivo: "c1.pdf", nome: null, codigo: "102", vencimento: "10/10/2026", pix_code: "00020101C-ANT" },
  { arquivo: "c2.pdf", nome: null, codigo: "102", vencimento: "10/11/2026", pix_code: "00020101C-EXATO" },
  { arquivo: "d.pdf", nome: null, codigo: "103", vencimento: null, pix_code: "00020101D", cpf: "***.444.444-**" },
  { arquivo: "e.pdf", nome: null, codigo: "104", vencimento: null, pix_code: "00020101E" },
]);
assert.equal(ws11["E2"]?.v, "00020101ANT");
assert.ok(!ws11["E3"]?.v, "FPD não usa o mês anterior");
assert.equal(ws11["E4"]?.v, "00020101C-EXATO");
assert.equal(ws11["E5"]?.v, "00020101D");
assert.ok(!ws11["E6"]?.v);
assert.match(r11.detalhes.find((d) => d.linha === 2)!.motivo, /SPD: fatura do mês anterior/);
assert.match(r11.detalhes.find((d) => d.linha === 5)!.motivo, /vencimento do PDF não lido/);
assert.equal(r11.preenchidas, 3);

// ---- [2026-12] DICA no relatório: PDF do mesmo cliente extraído com Código diferente/não lido ----
const wb12 = XLSX.utils.book_new();
const ws12 = XLSX.utils.aoa_to_sheet([
  ["OS", "CLIENTE", "VENCIMENTO", "PIX"],
  ["22067040", "MARIA SOUZA LIMA", "10/11/2026", ""], // PDF dela foi lido com Código errado (22067041)
  ["555", "JOSE PEREIRA", "10/11/2026", ""], // PDF dele foi extraído SEM Código lido
  ["777", "ANA CLARA", "10/11/2026", ""], // nenhum PDF com esse nome
]);
XLSX.utils.book_append_sheet(wb12, ws12, "Dicas");
const r12 = preencherPixNoWorkbook(wb12, [
  { arquivo: "MARIA SOUZA LIMA.pdf", nome: "MARIA SOUZA LIMA", codigo: "010/022067041", vencimento: "10/11/2026", pix_code: "00020101M" },
  { arquivo: "JOSE PEREIRA.pdf", nome: null, codigo: null, vencimento: null, pix_code: "00020101J" },
]);
assert.equal(r12.preenchidas, 0, "a dica nunca casa sozinha");
const m1 = r12.detalhes.find((d) => d.linha === 2)!.motivo;
assert.match(m1, /DICA: PDF "MARIA SOUZA LIMA.pdf" \(Código lido: 22067041, vencimento lido: 2026-11-10\).*OS da planilha é 22067040/);
assert.match(r12.detalhes.find((d) => d.linha === 3)!.motivo, /Código lido: não lido, vencimento lido: não lido/);
assert.doesNotMatch(r12.detalhes.find((d) => d.linha === 4)!.motivo, /DICA/);
console.log("casarPlanilhaPix: ok");

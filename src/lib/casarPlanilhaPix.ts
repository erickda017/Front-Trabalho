// Planilha do supervisor -> mesma planilha com o Pix preenchido.
//
// Uma linha recebe Pix quando bate com uma extração (pix_extracoes, de
// qualquer operador, com ou sem cliente cadastrado), por prioridade:
//   1. OS + VENCIMENTO + CLIENTE (nome do PDF ou do arquivo)
//   1b. [2026-12] OS + VENCIMENTO + CPF (para planilha SEM coluna de nome, ex. "PGT CLARO"): o CPF da planilha pode ter
//      dígitos faltando (zero à esquerda perdido, dígito sumido) e o do PDF pode vir mascarado -- ver `cpfBate`.
//   2. OS + VENCIMENTO (nome/CPF diferente ou não lido) -- desde que não haja 2
//      PDFs com essa OS + vencimento e Pix diferentes.
// OS = "Código" do cabeçalho do PDF ("22067040" == "010/022067040").
// OS sozinha não basta: o mesmo cliente tem uma fatura por mês, e Pix de
// outro vencimento é cobrança errada. Na dúvida, deixa vazio.
//
// Mexe direto nas células do workbook (não remonta via aoa) pra preservar
// todas as abas, colunas extras e valores originais. Pra .xlsx, o arquivo
// final NÃO sai do workbook do SheetJS (perde estilo) -- sai do arquivo
// original com `resumo.escritas` aplicadas (lib/xlsxPatch.ts).
import * as XLSX from "xlsx";
import { paraIso } from "./dataBr.ts";
import type { EscritaCelula } from "./xlsxPatch.ts";

export type ExtracaoPix = {
  arquivo: string | null;
  nome: string | null;
  codigo: string | null;
  vencimento: string | null;
  pix_code: string;
  /** [2026-12] CPF/CNPJ lido no PDF (pode vir parcial/mascarado) ou do cadastro do cliente. Opcional. */
  cpf?: string | null;
};

export type StatusLinha = "preenchida" | "ja_tinha_pix" | "ocupada" | "sem_extracao" | "divergente";
export type DetalheLinha = {
  aba: string;
  linha: number; // como o Excel mostra (1-based)
  os: string;
  cliente: string;
  vencimento: string; // ISO, como lido da planilha
  status: StatusLinha;
  motivo: string;
};

export type ResumoPlanilhaPix = {
  abas: string[]; // abas processadas (tinham OS + VENCIMENTO + CLIENTE ou CPF)
  puladas: { aba: string; motivo: string }[]; // abas ignoradas e por quê
  linhas: number;
  preenchidas: number;
  jaTinhamPix: number;
  semExtracao: number; // nenhuma extração com essa OS
  divergentes: number; // OS bateu, mas nome ou vencimento não
  ocupadas: number; // célula da coluna Pix já tinha OUTRO texto (não é Pix) -- não sobrescreve
  extracoesRecebidas: number; // total vindo do servidor
  extracoesComOs: number; // dessas, quantas têm OS + Pix (as únicas que podem casar)
  // [2026-10] Uma entrada por linha com OS -- vira o relatório CSV e a
  // tabela de divergências na tela. "Por que essa linha não recebeu Pix?"
  detalhes: DetalheLinha[];
  // Abas onde a coluna com nome de Pix tinha outro conteúdo (ex.: "PAGO
  // 14-08") e o Pix foi pra uma coluna "COD PIX" nova.
  colunasRedirecionadas: { aba: string; de: string; para: string }[];
  // [2026-10] Células escritas, pra aplicar no ARQUIVO ORIGINAL via
  // lib/xlsxPatch.ts sem perder formatação (ver comentário lá).
  escritas: EscritaCelula[];
};

function normalizar(v: unknown): string {
  return String(v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\.pdf$/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// "010/022067040" -> "22067040"; "22067040" -> "22067040".
export function chaveOs(v: unknown): string {
  const s = String(v ?? "");
  const depoisDaBarra = s.includes("/") ? s.slice(s.lastIndexOf("/") + 1) : s;
  return depoisDaBarra.replace(/\D/g, "").replace(/^0+/, "");
}

// [2026-12] CPF/CNPJ só em dígitos. A planilha tem CPFs com erro (zero à esquerda comido pelo Excel, dígito faltando) e o PDF
// pode trazer o documento mascarado ("***.456.789-**" -> "456789"), então a comparação é TOLERANTE:
//   - iguais depois de completar zeros à esquerda (CPF 11 / CNPJ 14); ou
//   - o mais curto (>= 6 dígitos) aparece, na ordem, dentro do mais longo (parte do número, ou número com dígito faltando).
// Nunca é a única chave: só vale junto com OS + vencimento já batendo.
export const soDigitos = (v: unknown): string => String(v ?? "").replace(/\D/g, "");
const MIN_DIGITOS_CPF = 6;
export function cpfBate(cpfPlanilha: unknown, cpfExtraido: unknown): boolean {
  const a = soDigitos(cpfPlanilha);
  const b = soDigitos(cpfExtraido);
  if (a.length < MIN_DIGITOS_CPF || b.length < MIN_DIGITOS_CPF) return false;
  const completar = (d: string) => (d.length <= 11 ? d.padStart(11, "0") : d.length <= 14 ? d.padStart(14, "0") : d);
  if (completar(a) === completar(b)) return true;
  const [curto, longo] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  for (const d of longo) if (d === curto[i]) i++;
  return i === curto.length;
}

// [2026-12] "2026-11-10" -> "2026-10-10" (mesmo dia no mês anterior; dia 31 vira o último dia do mês anterior).
export function mesAnteriorIso(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return "";
  let ano = Number(m[1]);
  let mes = Number(m[2]) - 1;
  if (mes === 0) {
    mes = 12;
    ano -= 1;
  }
  const dia = Math.min(Number(m[3]), new Date(Date.UTC(ano, mes, 0)).getUTCDate());
  return `${String(ano).padStart(4, "0")}-${String(mes).padStart(2, "0")}-${String(dia).padStart(2, "0")}`;
}

// Palavras inteiras: todas as palavras do nome mais curto (mín. 2) têm que
// estar no mais longo -- "DANUBIA PETRONILIO" casa "DANUBIA PETRONILIO DA
// SILVA", mas "PAULO" sozinho não casa nada.
export function nomeBate(nomePlanilha: unknown, e: Pick<ExtracaoPix, "nome" | "arquivo">): boolean {
  const alvo = normalizar(nomePlanilha).split(" ").filter(Boolean);
  return [e.nome, e.arquivo].some((fonte) => {
    const n = normalizar(fonte).split(" ").filter(Boolean);
    const [curto, longo] = n.length < alvo.length ? [n, alvo] : [alvo, n];
    return curto.length >= 2 && curto.every((p) => longo.includes(p));
  });
}

// Célula de data pode vir como serial do Excel (número), Date ou texto BR/ISO.
function vencimentoDaCelula(cel: XLSX.CellObject | undefined): string {
  if (!cel || cel.v == null || cel.v === "") return "";
  if (cel.v instanceof Date) return paraIso(cel.v.toISOString().slice(0, 10));
  // Serial do Excel: dias desde 30/12/1899.
  if (typeof cel.v === "number")
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(cel.v) * 86_400_000)
      .toISOString()
      .slice(0, 10);
  return paraIso(String(cel.v));
}

// Apelidos aceitos (cabeçalho já normalizado: minúsculo, sem acento,
// pontuação vira espaço -- "Nº OS" vira "n os", "DT. VENC." vira "dt venc").
const COL_OS = [
  /^os$/,
  /^o s$/,
  /^n os$/,
  /^num(ero)? (da )?os$/,
  /^cod(igo)? os$/,
  /ordem( de)? servico/,
  /^n[rm] contrato$/,
  /^(num(ero)? )?contrato$/,
];
const COL_NOME = [/^cliente$/, /^nome$/, /^nome (do )?cliente$/, /^titular$/, /razao social/];
// [2026-12] Planilha sem nome (ex.: "PGT CLARO": NR_CONTRATO, CPF, DAT_VENCIMENTO...) identifica o cliente pelo CPF.
// [2026-12] Coluna que diz se a linha é FPD ou SPD (na planilha: "SAFRA").
const COL_TIPO = [/^safra$/, /^tipo( de)? fatura$/, /^fpd spd$/];
const COL_CPF = [/^cpf$/, /^cpf cnpj$/, /^cnpj cpf$/, /^cpf ou cnpj$/, /^cpf cliente$/, /^cnpj$/, /^documento$/, /^doc$/];
const COL_VENC = [/^vencimento$/, /^venc$/, /^dt venc/, /^data (de )?venc/, /^vencto$/, /^dat(a)? (de )?venc/];
const COL_PIX = [/^cod pix$/, /^pix$/, /codigo.*pix/, /chave.*pix/, /pix.*copia/];
// Cabeçalho nem sempre está na 1ª linha (planilha com título em cima).
const LINHAS_PROCURA_CABECALHO = 15;

// Pix copia-e-cola (BR Code EMV) sempre começa com "000201".
export function pareceCodigoPix(t: string): boolean {
  return /^000201/.test(t.replace(/\s/g, ""));
}

function acharColuna(cabecalho: string[], regexes: RegExp[]): number {
  for (const r of regexes) {
    const i = cabecalho.findIndex((c) => r.test(c));
    if (i !== -1) return i;
  }
  return -1;
}

export function preencherPixNoWorkbook(
  wb: XLSX.WorkBook,
  extracoes: ExtracaoPix[],
): ResumoPlanilhaPix {
  const resumo: ResumoPlanilhaPix = {
    abas: [],
    puladas: [],
    linhas: 0,
    preenchidas: 0,
    jaTinhamPix: 0,
    semExtracao: 0,
    divergentes: 0,
    ocupadas: 0,
    extracoesRecebidas: extracoes.length,
    extracoesComOs: 0,
    detalhes: [],
    colunasRedirecionadas: [],
    escritas: [],
  };

  // [2026-12] DICAS no relatório: quando uma linha não casa, procura PDFs extraídos com o MESMO NOME (ou CPF) mas com Código/vencimento
  // diferentes ou não lidos -- é a causa mais comum de "subi o PDF certo e não casou" (Código lido errado/ausente, vencimento
  // não lido, PDF de outra fatura com o mesmo nome). Só explica; nunca casa por conta própria.
  const palavras = (v: unknown) => normalizar(v).split(" ").filter(Boolean);
  const bate = (a: string[], b: string[]) => {
    const [c, l] = b.length < a.length ? [b, a] : [a, b];
    return c.length >= 2 && c.every((p) => l.includes(p));
  };
  const indiceDicas = extracoes.map((e) => ({ e, nome: palavras(e.nome), arq: palavras(e.arquivo) }));
  const dicas = (os: string, nome: unknown, cpf: unknown): string => {
    const alvo = nome ? palavras(nome) : [];
    const doc = soDigitos(cpf);
    if (alvo.length < 2 && doc.length < 6) return "";
    const achados = indiceDicas
      .filter(
        (x) =>
          chaveOs(x.e.codigo) !== os &&
          ((alvo.length >= 2 && (bate(alvo, x.nome) || bate(alvo, x.arq))) || (doc.length >= 6 && cpfBate(doc, x.e.cpf))),
      )
      .slice(0, 3);
    if (!achados.length) return "";
    const texto = achados.map(
      (x) =>
        `PDF "${x.e.arquivo || x.e.nome || "?"}" (Código lido: ${chaveOs(x.e.codigo) || "não lido"}, vencimento lido: ${paraIso(x.e.vencimento) || "não lido"})`,
    );
    return ` | DICA: ${texto.join("; ")} -- mas a OS da planilha é ${os}: confira se o Código/vencimento lidos do PDF estão certos`;
  };

  // OS -> extrações (na ordem recebida: mais recente primeiro).
  const porOs = new Map<string, ExtracaoPix[]>();
  for (const e of extracoes) {
    const k = chaveOs(e.codigo);
    if (!k || !e.pix_code) continue;
    porOs.set(k, [...(porOs.get(k) ?? []), e]);
    resumo.extracoesComOs++;
  }

  for (const nomeAba of wb.SheetNames) {
    // [2026-12] "Log Pix" é o registro gravado pelo script do Google (mesmo cabeçalho OS/Cliente/Vencimento): nunca é aba de
    // dados (o script já a ignora; o upload manual passava a escrever uma coluna "COD PIX" dentro do log).
    if (normalizar(nomeAba) === "log pix") {
      resumo.puladas.push({ aba: nomeAba, motivo: "aba de log do script" });
      continue;
    }
    const ws = wb.Sheets[nomeAba];
    if (!ws?.["!ref"]) {
      resumo.puladas.push({ aba: nomeAba, motivo: "aba vazia" });
      continue;
    }
    const range = XLSX.utils.decode_range(ws["!ref"]);

    // [2026-12] BLOCOS DE CABEÇALHO. Uma aba pode ter mais de um layout, cada um com o seu cabeçalho (na aba "PGT" real:
    // linha 1 = cabeçalho antigo esquecido; linha 2 = cabeçalho de "NR_CONTRATO, CPF, NOME DO CLIENTE..." (linhas 3-41);
    // linha 46 = OUTRO cabeçalho, "contrato, CLIENTE, VENCIMENTO, Código PIX..." (linhas 47+), com as colunas em outra
    // ordem). Cada linha que tenha OS + VENCIMENTO + (CLIENTE ou CPF) abre um bloco, que vale até o próximo cabeçalho.
    // Cabeçalhos em linhas SEGUIDAS são um só (vale o de baixo, o que está sobre os dados).
    type Bloco = {
      r0: number;
      rFim: number;
      cabecalho: string[];
      colOs: number;
      colNome: number;
      colCpf: number;
      colVenc: number;
      colTipo: number;
    };
    let faltando: string[] = ["OS", "CLIENTE (ou CPF)", "VENCIMENTO"];
    const lerCabecalho = (r: number) => {
      const linha: string[] = [];
      for (let c = range.s.c; c <= range.e.c; c++)
        linha[c] = normalizar(ws[XLSX.utils.encode_cell({ r, c })]?.v);
      return {
        linha,
        o: acharColuna(linha, COL_OS),
        n: acharColuna(linha, COL_NOME),
        cp: acharColuna(linha, COL_CPF),
        v: acharColuna(linha, COL_VENC),
        t: acharColuna(linha, COL_TIPO),
      };
    };
    const blocos: Bloco[] = [];
    let anteriorEraCabecalho = false;
    for (let r = range.s.r; r <= range.e.r; r++) {
      const { linha, o, n, cp, v, t } = lerCabecalho(r);
      const falta = [o === -1 && "OS", n === -1 && cp === -1 && "CLIENTE (ou CPF)", v === -1 && "VENCIMENTO"].filter(
        Boolean,
      ) as string[];
      if (!falta.length) {
        const bloco: Bloco = { r0: r, rFim: range.e.r, cabecalho: linha, colOs: o, colNome: n, colCpf: cp, colVenc: v, colTipo: t };
        if (anteriorEraCabecalho) blocos[blocos.length - 1] = bloco; // cabeçalho empilhado: vale o de baixo
        else blocos.push(bloco);
        anteriorEraCabecalho = true;
        continue;
      }
      anteriorEraCabecalho = false;
      if (r < range.s.r + LINHAS_PROCURA_CABECALHO && falta.length < faltando.length) faltando = falta; // melhor palpite pro aviso
    }
    blocos.forEach((b, i) => {
      if (i + 1 < blocos.length) b.rFim = blocos[i + 1]!.r0 - 1;
    });
    if (!blocos.length) {
      resumo.puladas.push({ aba: nomeAba, motivo: `sem coluna ${faltando.join(", ")}` });
      continue;
    }

    const celAba = (r: number, c: number) => ws[XLSX.utils.encode_cell({ r, c })];
    const textoDe = (r: number, c: number) => String(celAba(r, c)?.v ?? "").trim();

    for (const { r0, rFim, cabecalho, colOs, colNome, colCpf, colVenc, colTipo } of blocos) {
      // [2026-10] Cabeçalho com nome de Pix não garante que a coluna é de Pix:
      // na planilha real, Agosto tem "COD PIX" com "PAGO 14-08" nas 289
      // linhas (é a coluna de OBS renomeada). Entre as colunas com nome de
      // Pix, usa a 1ª que só tem Pix (ou está vazia) -- assim a "COD PIX"
      // criada numa rodada anterior é reaproveitada, em vez de criar uma
      // coluna nova a cada mês. Coluna "de Pix" com outro texto nunca é usada.
      let colPix = -1;
      let primeiraOcupada = -1;
      for (let c = 0; c < cabecalho.length && colPix === -1; c++) {
        if (!COL_PIX.some((re) => re.test(cabecalho[c] ?? ""))) continue;
        // [2026-12] "É coluna de Pix?": só Pix e vazias, OU a maioria (>= 2/3) dos preenchidos é Pix (a aba "PGT" real tem 23 Pix e
        // 7 anotações "pago cli"/"Renegociacao" na coluna PIX -- criar uma coluna nova por causa de 7 notas espalhava os Pix em
        // 2 colunas). Anotação nunca é sobrescrita (célula ocupada). Coluna sem nenhum Pix e com outro texto (ex.: "PAGO 14-08"
        // em 289 linhas) continua não sendo coluna de Pix.
        let pix = 0;
        let outros = 0;
        for (let r = r0 + 1; r <= rFim; r++) {
          const t = textoDe(r, c);
          if (!t) continue;
          if (pareceCodigoPix(t)) pix++;
          else outros++;
        }
        const limpa = outros === 0 || (pix >= 1 && pix >= outros * 2);
        if (limpa) colPix = c;
        else if (primeiraOcupada === -1) primeiraOcupada = c;
      }
      if (colPix === -1 && primeiraOcupada !== -1) {
        resumo.colunasRedirecionadas.push({ aba: nomeAba, de: XLSX.utils.encode_col(primeiraOcupada), para: "" });
      }
      const colunaNova = colPix === -1;
      if (colunaNova) {
        // Primeira coluna depois do último cabeçalho preenchido que esteja
        // VAZIA em todas as linhas de dados (o !ref pode incluir colunas só
        // formatadas; e nunca escreve por cima de dado sem cabeçalho).
        colPix = cabecalho.reduce((ultimo, c, i) => (c ? i : ultimo), range.s.c) + 1;
        const colunaVazia = (c: number) => {
          for (let r = r0 + 1; r <= rFim; r++) if (textoDe(r, c)) return false;
          return true;
        };
        while (!colunaVazia(colPix)) colPix++;
        XLSX.utils.sheet_add_aoa(ws, [["COD PIX"]], { origin: { r: r0, c: colPix } });
        resumo.escritas.push({
          aba: nomeAba,
          r: r0,
          c: colPix,
          valor: "COD PIX",
          estiloDe: { r: r0, c: colPix - 1 },
        });
        const red = resumo.colunasRedirecionadas.find((x) => x.aba === nomeAba && !x.para);
        if (red) red.para = XLSX.utils.encode_col(colPix);
      }
      if (!resumo.abas.includes(nomeAba)) resumo.abas.push(nomeAba);

      for (let r = r0 + 1; r <= rFim; r++) {
        const cel = (c: number) => celAba(r, c);
        const os = chaveOs(cel(colOs)?.v);
        if (!os) continue;
        resumo.linhas++;
        const venc = vencimentoDaCelula(cel(colVenc));
        const nome = colNome === -1 ? undefined : cel(colNome)?.v;
        const cpfPlanilha = colCpf === -1 ? undefined : cel(colCpf)?.v;
        const detalhe = (status: StatusLinha, motivo: string) =>
          resumo.detalhes.push({
            aba: nomeAba,
            linha: r + 1,
            os,
            cliente: String(nome ?? (cpfPlanilha ? `CPF …${soDigitos(cpfPlanilha).slice(-4)}` : "")), // CPF mascarado: o relatório é compartilhado
            vencimento: venc,
            status,
            motivo,
          });

        const atual = textoDe(r, colPix);
        if (atual) {
          if (pareceCodigoPix(atual)) {
            resumo.jaTinhamPix++;
            detalhe("ja_tinha_pix", "célula Pix já preenchida -- não sobrescreve");
          } else {
            resumo.ocupadas++;
            detalhe(
              "ocupada",
              `célula Pix tem outro texto ("${atual.slice(0, 40)}") -- não sobrescreve`,
            );
          }
          continue;
        }

        const candidatas = porOs.get(os);
        if (!candidatas) {
          resumo.semExtracao++;
          detalhe("sem_extracao", 'nenhum PDF extraído com essa OS no "Código"' + dicas(os, nome, cpfPlanilha));
          continue;
        }

        // [2026-10] Prioridades (pedido do supervisor):
        //   1. OS + vencimento + nome batem -> preenche;
        //   1b. [2026-12] OS + vencimento + CPF (inteiro ou parte dele, tolerando dígitos faltando) batem -> preenche;
        //   2. OS + vencimento batem (nome/CPF diferente ou não lido no PDF) ->
        //      preenche também: OS + vencimento já identificam a fatura.
        //      Só não preenche se houver PDFs com OS + vencimento iguais e Pix
        //      DIFERENTES (aí não dá pra saber qual é o certo).
        // OS sozinha continua não bastando (Pix de outro mês = cobrança errada).
        let mesmoVenc = venc ? candidatas.filter((e) => paraIso(e.vencimento) === venc) : [];
        // [2026-12] Fallbacks (só quando NENHUM PDF tem o vencimento exato da planilha), sempre sinalizados no relatório:
        //   a) linha SPD: a fatura em cobrança é a do MÊS ANTERIOR ao vencimento da planilha (na planilha real, os 26 PDFs
        //      "de outro vencimento" das linhas SPD estavam todos exatamente 1 mês antes: PDF 10/10, planilha 10/11);
        //   b) o PDF não teve o vencimento lido, mas o nome OU o CPF batem com a linha (OS + nome/CPF).
        let sufixo = "";
        const ehSpd = colTipo !== -1 && normalizar(cel(colTipo)?.v) === "spd";
        if (!mesmoVenc.length && venc && ehSpd) {
          const anterior = mesAnteriorIso(venc);
          mesmoVenc = anterior ? candidatas.filter((e) => paraIso(e.vencimento) === anterior) : [];
          if (mesmoVenc.length) sufixo = " (SPD: fatura do mês anterior ao vencimento da planilha)";
        }
        if (!mesmoVenc.length) {
          mesmoVenc = candidatas.filter(
            (e) => !paraIso(e.vencimento) && ((colNome !== -1 && nomeBate(nome, e)) || (colCpf !== -1 && cpfBate(cpfPlanilha, e.cpf))),
          );
          if (mesmoVenc.length) sufixo = " (vencimento do PDF não lido)";
        }
        const porNome = colNome === -1 ? undefined : mesmoVenc.find((e) => nomeBate(nome, e));
        const porCpf = colCpf === -1 ? undefined : mesmoVenc.find((e) => cpfBate(cpfPlanilha, e.cpf));
        const pixDistintos = new Set(mesmoVenc.map((e) => e.pix_code));
        const certa = porNome ?? porCpf ?? (pixDistintos.size === 1 ? mesmoVenc[0] : undefined);
        const criterio =
          (porNome ? "OS + vencimento + nome" : porCpf ? "OS + vencimento + CPF" : "OS + vencimento") + sufixo;
        if (!certa && pixDistintos.size > 1) {
          resumo.divergentes++;
          detalhe(
            "divergente",
            `OS + vencimento batem com ${pixDistintos.size} PDFs de Pix diferentes e nenhum com o ${colNome === -1 ? "CPF" : "nome"} da planilha -- ambíguo`,
          );
          continue;
        }
        if (!certa) {
          resumo.divergentes++;
          const porque = candidatas.slice(0, 3).map((e) => {
            const problemas = [
              !venc
                ? "vencimento vazio/ilegível na planilha"
                : paraIso(e.vencimento) !== venc
                  ? `vencimento do PDF ${paraIso(e.vencimento) || "não lido"}`
                  : "",
              colNome !== -1 && !nomeBate(nome, e) ? `nome no PDF "${e.nome || e.arquivo || "?"}"` : "",
            ].filter(Boolean);
            return problemas.join(" e ");
          });
          detalhe(
            "divergente",
            `OS achada em ${candidatas.length} PDF(s), mas: ${porque.join(" | ")}`,
          );
          continue;
        }

        XLSX.utils.sheet_add_aoa(ws, [[certa.pix_code]], { origin: { r, c: colPix } });
        // Coluna criada agora: herda o estilo (borda/cor da linha) da vizinha.
        resumo.escritas.push({
          aba: nomeAba,
          r,
          c: colPix,
          valor: certa.pix_code,
          ...(colunaNova ? { estiloDe: { r, c: colPix - 1 } } : {}),
        });
        resumo.preenchidas++;
        detalhe("preenchida", `${criterio} -- PDF "${certa.arquivo || certa.nome || "?"}"`);
      }
    }
  }

  return resumo;
}

// [2026-12] Orquestra a leitura dos campos do cabeçalho do boleto (Código, vencimento, nome, valor, linha digitável) 100% PRÓPRIA:
// o Worker externo `processo-de-pdf` (OCR.space) foi APOSENTADO -- nenhum dado do PDF sai mais para serviço de terceiros.
//
//   1. TEXTO EMBUTIDO no PDF (instantâneo; só PDFs digitais) -- textoCabecalhoPdf.ts
//   2. OCR LOCAL (Tesseract.js: no navegador, servido do próprio site; ou em Node, no extrator local) -- ocrLocal.ts. É o principal para
//      PDF imagem (todos os da Claro): nos PDFs reais, Código e vencimento 100% certos, 0 errados.
//
// JUNÇÃO POR CAMPO: cada etapa só preenche o que ainda está vazio; um campo já lido nunca é sobrescrito.
//
// Cada resultado traz DE ONDE veio cada campo (`fontes`) e o MOTIVO quando faltou Código/vencimento (`motivo`); se o OCR nem carregou,
// o motivo leva o erro real (ex.: "ocr_local_indisponivel:failed_to_fetch") -- a tela de Pix mostra isso em vez de um "não lido" seco.
//
// Separado de pixWorkerClient.ts (que só liga isto ao navegador) pra poder ser testado em Node -- ver camposBoleto.check.ts.
import { extrairCamposPorTexto } from "./textoCabecalhoPdf.ts";
import { codigoPlausivel, lerCabecalhoPorOcr, type AmbienteOcr, type CamposOcrLocal } from "./ocrLocal.ts";

export type CamposBoleto = {
  pixCopiaColaTexto: string | null;
  valor: string | null;
  vencimento: string | null;
  linhaDigitavel: string | null;
  codigo: string | null;
  nome: string | null;
  cpf: string | null; // [2026-12] só dígitos, pode ser parcial (boleto mascarado)
};

export type DepsCamposBoleto = {
  ambienteOcr: () => Promise<AmbienteOcr>;
  // Injeção para teste: leitor do OCR local (padrão: ocrLocal.lerCabecalhoPorOcr).
  lerCabecalhoOcr?: (doc: any, amb: AmbienteOcr) => Promise<CamposOcrLocal | null>;
  log?: (nivel: "info" | "warn", msg: string) => void;
};

const vazio = (): CamposBoleto => ({
  pixCopiaColaTexto: null,
  valor: null,
  vencimento: null,
  linhaDigitavel: null,
  codigo: null,
  nome: null,
  cpf: null,
});

export type FonteCampo = "texto" | "ocr_local";

// Resultado + de onde veio cada coisa (pra log/diagnóstico).
export type ResultadoCampos = {
  campos: CamposBoleto | null;
  fonteCodigo: FonteCampo | null;
  fontes: Partial<Record<keyof CamposBoleto, FonteCampo>>;
  ocrIndisponivel: boolean;
  // Erro real do OCR quando ele não carregou (texto livre; só para log).
  ocrErro: string | null;
  // null = Código e vencimento lidos. Senão, códigos separados por ";" -- ver `descreverMotivoLeitura`.
  motivo: string | null;
};

// "DD/MM/AAAA" com data de verdade (rejeita "XX/XX/XXXX" do folheto e leituras impossíveis como 45/13/2026).
export function vencimentoPlausivel(v: string | null | undefined): boolean {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(v ?? ""));
  if (!m) return false;
  const [d, mes, a] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return d >= 1 && d <= 31 && mes >= 1 && mes <= 12 && a >= 2000 && a <= 2100;
}

const faltaEssencial = (c: CamposBoleto) => !c.codigo || !c.vencimento;

// "Failed to fetch" -> "failed_to_fetch" (só [a-z0-9_], curto): cabe no código de motivo que o backend aceita.
export function detalheCurto(erro: unknown): string {
  return String((erro as Error)?.message ?? erro ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 100);
}

export function motivoDaLeitura(
  c: CamposBoleto,
  { ocrIndisponivel, ocrErro }: { ocrIndisponivel: boolean; ocrErro?: string | null },
): string | null {
  if (c.codigo && c.vencimento) return null;
  const falta = !c.codigo && !c.vencimento ? "codigo_e_vencimento_nao_lidos" : !c.codigo ? "codigo_nao_lido" : "vencimento_nao_lido";
  const detalhe = ocrErro ? detalheCurto(ocrErro) : "";
  return [falta, ocrIndisponivel && `ocr_local_indisponivel${detalhe ? ":" + detalhe : ""}`].filter(Boolean).join(";");
}

export async function extrairCamposDoBoleto(
  doc: any,
  nomeArquivo: string,
  deps: DepsCamposBoleto,
): Promise<ResultadoCampos> {
  const log = deps.log ?? (() => {});
  let campos = vazio();
  const fontes: ResultadoCampos["fontes"] = {};
  let ocrIndisponivel = false;
  let ocrErro: string | null = null;

  // Só preenche o que está vazio; registra a fonte de cada campo.
  const absorver = (extra: Partial<CamposBoleto> | null | undefined, fonte: FonteCampo) => {
    if (!extra) return;
    for (const k of Object.keys(campos) as (keyof CamposBoleto)[]) {
      // Valor-exemplo do folheto da página 1 ("000/000000000", "XX/XX/XXXX") nunca é Código/vencimento de verdade.
      if (k === "codigo" && extra.codigo && !codigoPlausivel(extra.codigo)) continue;
      if (k === "vencimento" && extra.vencimento && !vencimentoPlausivel(extra.vencimento)) continue;
      if (!campos[k] && extra[k]) {
        campos[k] = extra[k] as never;
        fontes[k] ??= fonte;
      }
    }
  };

  // 1. Texto embutido (PDF digital).
  try {
    const { semTexto, ...lidos } = await extrairCamposPorTexto(doc);
    if (!semTexto) absorver(lidos, "texto");
  } catch (err) {
    log("warn", `[boleto] leitura de texto falhou em ${nomeArquivo}: ${(err as Error).message}`);
  }

  // 2. OCR local (PDF imagem).
  if (faltaEssencial(campos)) {
    try {
      const ocr = await (deps.lerCabecalhoOcr ?? lerCabecalhoPorOcr)(doc, await deps.ambienteOcr());
      absorver(ocr, "ocr_local");
    } catch (err) {
      ocrIndisponivel = true;
      ocrErro = (err as Error)?.message || String(err);
      log("warn", `[boleto] OCR local indisponível em ${nomeArquivo}: ${ocrErro}`);
    }
  }

  const motivo = motivoDaLeitura(campos, { ocrIndisponivel, ocrErro });
  return {
    campos: Object.values(campos).some(Boolean) ? campos : null,
    fonteCodigo: fontes.codigo ?? null,
    fontes,
    ocrIndisponivel,
    ocrErro,
    motivo,
  };
}

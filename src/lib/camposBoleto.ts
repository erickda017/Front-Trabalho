// [2026-12] REESCRITO (Fase 1 da "leitura própria"): Orquestra a leitura dos campos do cabeçalho do boleto (Código,
// vencimento, nome, valor, linha digitável), SEM depender de serviço externo para o essencial.
//
//   1. TEXTO EMBUTIDO no PDF (instantâneo; só PDFs digitais) -- textoCabecalhoPdf.ts
//   2. OCR LOCAL no navegador (Tesseract.js, servido do próprio site) -- ocrLocal.ts. É o principal para PDF imagem
//      (todos os da Claro): nos 95 PDFs reais, 95/95 Códigos e 92/95 vencimentos certos, 0 errados.
//   3. WORKER externo `processo-de-pdf` (OCR.space) -- só RESERVA, e só se ainda faltar Código ou vencimento
//      (ou, no modo "complemento", também valor/linha digitável). Pode ser desligado de vez (VITE_WORKER_MODO=desligado).
//
// JUNÇÃO POR CAMPO: cada etapa só preenche o que ainda está vazio; um campo já lido nunca é sobrescrito. Antes, o leitor
// PARAVA ao achar o Código no Worker -- se o vencimento não vinha, ele nunca era tentado pelas outras etapas (bug da "Sônia":
// saiu com OS e sem vencimento). Agora falta vencimento => próxima etapa tenta só ele.
//
// Cada resultado traz DE ONDE veio cada campo (`fontes`) e o MOTIVO quando faltou Código/vencimento (`motivo`) -- a tela de
// Pix mostra isso em vez de um "não lido" seco.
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

export type RespostaWorkerBruta = { status: number | "rede" | "timeout"; json: any };

export type ModoWorker = "reserva" | "complemento" | "desligado";

export type DepsCamposBoleto = {
  // Faz o POST pro Worker com o recorte da página `p` e devolve status + JSON.
  chamarWorker: (doc: any, p: number) => Promise<RespostaWorkerBruta | null>;
  ambienteOcr: () => Promise<AmbienteOcr>;
  // Injeção para teste: leitor do OCR local (padrão: ocrLocal.lerCabecalhoPorOcr).
  lerCabecalhoOcr?: (doc: any, amb: AmbienteOcr) => Promise<CamposOcrLocal | null>;
  // "reserva" (padrão): Worker só se faltar Código/vencimento. "complemento": também para valor/linha digitável (1 tentativa,
  // nunca atrasa nem bloqueia o essencial). "desligado": nunca chama.
  modoWorker?: ModoWorker;
  esperar?: (ms: number) => Promise<void>;
  log?: (nivel: "info" | "warn", msg: string) => void;
};

export const ESPERAS_RETENTATIVA_MS = [2000, 5000];
const MAX_PAGINAS_WORKER = 2;

const vazio = (): CamposBoleto => ({
  pixCopiaColaTexto: null,
  valor: null,
  vencimento: null,
  linhaDigitavel: null,
  codigo: null,
  nome: null,
  cpf: null,
});

function transitorio(r: RespostaWorkerBruta | null): boolean {
  if (!r) return true;
  if (r.status === "rede" || r.status === "timeout") return true;
  if (r.status === 429 || (typeof r.status === "number" && r.status >= 500)) return true;
  return r.status === 200 && !r.json; // 200 sem JSON = resposta quebrada
}

function camposDaResposta(r: RespostaWorkerBruta | null): CamposBoleto | null {
  if (!r || r.status !== 200 || !r.json?.success) return null;
  const d = r.json.data ?? {};
  return {
    pixCopiaColaTexto: d.pixCopiaCola ?? null,
    valor: d.valor ?? null,
    vencimento: d.vencimento ?? null,
    linhaDigitavel: d.linhaDigitavel ?? null,
    codigo: d.codigo ?? null,
    nome: d.nome ?? null,
    cpf: typeof d.cpf === "string" ? d.cpf.replace(/\D/g, "") || null : null,
  };
}

export type FonteCampo = "texto" | "ocr_local" | "worker";

// Resultado + de onde veio cada coisa (pra log/diagnóstico).
export type ResultadoCampos = {
  campos: CamposBoleto | null;
  fonteCodigo: FonteCampo | null;
  fontes: Partial<Record<keyof CamposBoleto, FonteCampo>>;
  workerFalhou: boolean;
  ocrIndisponivel: boolean;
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

export function motivoDaLeitura(
  c: CamposBoleto,
  { ocrIndisponivel, workerFalhou }: { ocrIndisponivel: boolean; workerFalhou: boolean },
): string | null {
  if (c.codigo && c.vencimento) return null;
  const falta = !c.codigo && !c.vencimento ? "codigo_e_vencimento_nao_lidos" : !c.codigo ? "codigo_nao_lido" : "vencimento_nao_lido";
  return [falta, ocrIndisponivel && "ocr_local_indisponivel", workerFalhou && "worker_falhou"].filter(Boolean).join(";");
}

export async function extrairCamposDoBoleto(
  doc: any,
  nomeArquivo: string,
  deps: DepsCamposBoleto,
): Promise<ResultadoCampos> {
  const esperar = deps.esperar ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const log = deps.log ?? (() => {});
  const modo = deps.modoWorker ?? "reserva";
  let campos = vazio();
  const fontes: ResultadoCampos["fontes"] = {};
  let workerFalhou = false;
  let ocrIndisponivel = false;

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
      log("warn", `[boleto] OCR local indisponível em ${nomeArquivo}: ${(err as Error).message}`);
    }
  }

  // 3. Worker externo: reserva (só se faltar Código/vencimento) ou complemento (também valor/linha digitável).
  const faltaComplemento = !campos.valor || !campos.linhaDigitavel;
  const querWorker = modo !== "desligado" && (faltaEssencial(campos) || (modo === "complemento" && faltaComplemento));
  if (querWorker) {
    const tentativas = faltaEssencial(campos) ? ESPERAS_RETENTATIVA_MS.length : 0; // complemento: 1 tentativa só
    const paginas = faltaEssencial(campos) ? Math.min(MAX_PAGINAS_WORKER, doc.numPages) : 1;
    log("info", `[boleto] ${nomeArquivo}: ${faltaEssencial(campos) ? "faltou Código/vencimento" : "completando valor/linha digitável"} -- consultando o Worker`);
    for (let p = 1; p <= paginas; p++) {
      let resposta: RespostaWorkerBruta | null = null;
      for (let tentativa = 0; tentativa <= tentativas; tentativa++) {
        resposta = await deps.chamarWorker(doc, p).catch(() => null);
        if (!transitorio(resposta)) break;
        if (tentativa < tentativas) {
          log("warn", `[boleto] Worker falhou (${resposta?.status ?? "erro"}) em ${nomeArquivo} pág. ${p} -- nova tentativa ${tentativa + 2}/${tentativas + 1}`);
          await esperar(ESPERAS_RETENTATIVA_MS[tentativa]!);
        }
      }
      if (transitorio(resposta)) workerFalhou = true;
      absorver(camposDaResposta(resposta), "worker");
      if (!faltaEssencial(campos)) break; // Código e vencimento lidos: não precisa da próxima página
    }
  }

  const motivo = motivoDaLeitura(campos, { ocrIndisponivel, workerFalhou });
  return {
    campos: Object.values(campos).some(Boolean) ? campos : null,
    fonteCodigo: fontes.codigo ?? null,
    fontes,
    workerFalhou,
    ocrIndisponivel,
    motivo,
  };
}

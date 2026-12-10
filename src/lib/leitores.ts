// [2026-12] Quantos PDFs o navegador lê AO MESMO TEMPO (cada "leitor" = 1 PDF no OCR local, que usa 2 workers do Tesseract, ~200 MB).
// Antes era fixo (2 leitores, 3 PDFs por vez, pacotes de 10 com espera entre eles). Agora acompanha a máquina (núcleos e memória) e o operador
// pode ajustar na tela de Pix; a escolha fica salva neste navegador. Sem dependências: usado pelo OCR, pelo leitor de QR e pela tela.
const CHAVE = "pix.leitores";
const MAXIMO = 8;

type NavegadorComMemoria = Navigator & { deviceMemory?: number };

/** Sugestão pela máquina: 1 com menos de 4 núcleos; senão metade dos núcleos (máx. 6), e no máx. 2 se a memória informada for ≤ 4 GB. */
export function leitoresSugeridos(nucleos?: number, memoriaGb?: number): number {
  const n =
    nucleos ?? (typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined) ?? 2;
  const mem =
    memoriaGb ??
    (typeof navigator !== "undefined"
      ? (navigator as NavegadorComMemoria).deviceMemory
      : undefined);
  if (n < 4) return 1;
  let sugestao = Math.min(Math.floor(n / 2), 6);
  if (mem && mem <= 4) sugestao = Math.min(sugestao, 2);
  return Math.max(1, sugestao);
}

/** O que o operador escolheu na tela (null = automático). */
export function leitoresSalvos(): number | null {
  try {
    const salvo = Number(globalThis.localStorage?.getItem(CHAVE));
    if (Number.isInteger(salvo) && salvo >= 1 && salvo <= MAXIMO) return salvo;
  } catch {
    /* sem localStorage */
  }
  return null;
}

export function leitoresAtuais(): number {
  try {
    const salvo = Number(globalThis.localStorage?.getItem(CHAVE));
    if (Number.isInteger(salvo) && salvo >= 1 && salvo <= MAXIMO) return salvo;
  } catch {
    /* sem localStorage (SSR, modo privado): usa a sugestão */
  }
  return leitoresSugeridos();
}

/** n = null volta ao automático. */
export function definirLeitores(n: number | null) {
  try {
    if (n === null) globalThis.localStorage?.removeItem(CHAVE);
    else
      globalThis.localStorage?.setItem(CHAVE, String(Math.min(MAXIMO, Math.max(1, Math.round(n)))));
  } catch {
    /* ignora */
  }
}

export const LEITORES_MAXIMO = MAXIMO;

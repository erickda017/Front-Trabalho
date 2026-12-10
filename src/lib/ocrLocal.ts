// [2026-10] OCR LOCAL do cabeçalho do boleto (Tesseract.js, no navegador ou em Node) --
// [2026-12] hoje é o ÚNICO leitor de PDF imagem (o Worker externo `processo-de-pdf` foi aposentado; ver camposBoleto.ts).
//
// Por quê: os boletos reais da Claro (95 PDFs de novembro/2026 no
// REPO-DE-TESTES) são IMAGEM pura -- não têm camada de texto, então a leitura
// de texto (textoCabecalhoPdf.ts) não acha nada neles, e quando o Worker caía
// nenhum PDF ganhava Código.
//
// Algoritmo (validado nos 95: 95 códigos certos, 0 errados):
//  1. Renderiza o topo (15%) da página e roda OCR geral só pra ACHAR o
//     rótulo "Código" (posição na imagem). Se não achar, tenta de novo no
//     modo "texto esparso". Páginas 1..3 (a 1ª às vezes é propaganda).
//  2. RE-RENDERIZA só a caixa logo abaixo do rótulo, direto do PDF, com a
//     letra em ~45px (ampliar o recorte já reduzido não recupera detalhe --
//     era o que fazia "747" virar "417"/"141"). Limite direito = rótulo
//     "Vencimento" ao lado (senão pega o "10" da data).
//  3. Lê essa caixa 3x (3 ampliações), aceitando só dígitos e "/", modo
//     linha única. Só aceita o código se >= 2 leituras derem EXATAMENTE o
//     mesmo valor e ele for o mais votado sem empate. Na dúvida, null --
//     código errado casa o Pix com a pessoa errada, é pior que nenhum.
//  Vencimento: mesmo método, embaixo do rótulo "Vencimento" (até "Valor").
//  Nome: texto antes de "Código" na mesma linha (best-effort).

export type CanvasLike = {
  width: number;
  height: number;
  getContext(tipo: "2d"): any;
};
export type AmbienteOcr = {
  criarCanvas: (largura: number, altura: number) => CanvasLike;
  // Converte o canvas no que o Tesseract aceita (navegador: o próprio canvas).
  paraImagem: (canvas: CanvasLike) => any;
  criarWorkerTesseract: () => Promise<any>; // worker "por" já carregado
  // [2026-12] Quantos PDFs podem ser lidos AO MESMO TEMPO (cada leitor = 2 workers do Tesseract, ~200MB de memória no navegador).
  // Padrão 1 (sequencial).
  maxParalelo?: number;
  PSM: { AUTO: string; SPARSE_TEXT: string; SINGLE_LINE: string };
};

export type CamposOcrLocal = {
  codigo: string | null;
  vencimento: string | null;
  nome: string | null;
  /** [2026-12] Valor da fatura ("93,24" / "1.234,56"), lido e CONFIRMADO como o Código. Usado em {{valor}} das mensagens. */
  valor?: string | null;
};

const LARGURA_RENDER = 2000;
const FRACAO_TOPO = 0.15;
const ALTURA_LETRA_ALVO = 45;
const MAX_PAGINAS = 3;

type Palavra = { text: string; bbox: { x0: number; y0: number; x1: number; y1: number } };

function palavrasDe(data: any): Palavra[] {
  return (data?.blocks ?? []).flatMap((b: any) =>
    (b.paragraphs ?? []).flatMap((p: any) => (p.lines ?? []).flatMap((l: any) => l.words ?? [])),
  );
}

function paraCinza(ctx: any, w: number, h: number) {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data as Uint8ClampedArray;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
}

// Voto: vence quem tiver >= 2 leituras iguais e mais votos que o 2º.
export function consenso(leituras: (string | null)[]): string | null {
  const votos = new Map<string, number>();
  for (const v of leituras) if (v) votos.set(v, (votos.get(v) ?? 0) + 1);
  const ordem = [...votos.entries()].sort((a, b) => b[1] - a[1]);
  const [primeiro, segundo] = ordem;
  if (!primeiro || primeiro[1] < 2) return null;
  if (segundo && segundo[1] === primeiro[1]) return null;
  return primeiro[0];
}

function dataValidaOcr(t: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t);
  if (!m) return null;
  const [d, mes, a] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return d >= 1 && d <= 31 && mes >= 1 && mes <= 12 && a >= 2000 && a <= 2100 ? t : null;
}

// [2026-12] Código que é só zeros ("000/000000000") é o EXEMPLO do folheto que a Claro põe na página 1 de algumas faturas: nunca é um
// Código real (chaveOs() o transformaria em vazio). Rejeitar aqui faz o leitor seguir para a página da fatura de verdade.
export function codigoPlausivel(c: string | null | undefined): boolean {
  const depois = String(c ?? "").split("/").pop() ?? "";
  return /[1-9]/.test(depois.replace(/\D/g, ""));
}

type ConjuntoOcr = { geral: any; digitos: any };

// [2026-12] POOL de leitores (cada um = worker "geral" + worker "dígitos"). Um PDF usa UM leitor do começo ao fim (o worker "geral" troca
// de modo AUTO <-> SPARSE_TEXT no meio de um PDF: dois PDFs no mesmo leitor misturariam as leituras), mas PDFs diferentes podem usar leitores
// diferentes ao mesmo tempo (`amb.maxParalelo`). Leitores são criados sob demanda e reaproveitados.
type Slot = { pronto: Promise<ConjuntoOcr>; livre: boolean };
const slots: Slot[] = [];
const esperando: Array<() => void> = [];

async function criarConjunto(amb: AmbienteOcr): Promise<ConjuntoOcr> {
  const [geral, digitos] = await Promise.all([amb.criarWorkerTesseract(), amb.criarWorkerTesseract()]);
  // Sem "aprendizado" entre imagens: com ele, o resultado de um PDF dependia dos PDFs lidos antes (o mesmo boleto lia certo
  // sozinho e errado no meio do lote).
  for (const w of [geral, digitos])
    await w.setParameters({
      classify_enable_learning: "0",
      classify_enable_adaptive_matcher: "0",
    });
  await digitos.setParameters({
    tessedit_char_whitelist: LISTA_DIGITOS,
    tessedit_pageseg_mode: amb.PSM.SINGLE_LINE,
  });
  return { geral, digitos };
}

const LISTA_DIGITOS = "0123456789/";

function novoSlot(amb: AmbienteOcr): Slot {
  const slot: Slot = { pronto: criarConjunto(amb), livre: true };
  slot.pronto.catch(() => {
    const i = slots.indexOf(slot);
    if (i >= 0) slots.splice(i, 1); // falhou ao carregar: deixa tentar de novo no próximo PDF
  });
  slots.push(slot);
  return slot;
}

async function comConjunto<T>(amb: AmbienteOcr, usar: (c: ConjuntoOcr) => Promise<T>): Promise<T> {
  const max = Math.max(1, amb.maxParalelo ?? 1);
  let slot = slots.find((x) => x.livre);
  while (!slot) {
    if (slots.length < max) {
      slot = novoSlot(amb);
    } else {
      await new Promise<void>((ok) => esperando.push(ok));
      slot = slots.find((x) => x.livre);
    }
  }
  slot.livre = false;
  try {
    return await usar(await slot.pronto); // lança se o Tesseract não carregar
  } finally {
    slot.livre = true;
    esperando.shift()?.();
  }
}

/** [2026-12] AQUECIMENTO: cria já os leitores (worker + motor WASM + idioma, ~3-5 s cada) para o 1º PDF não pagar essa espera. Não lança. */
export async function aquecerOcrLocal(amb: AmbienteOcr): Promise<void> {
  const max = Math.max(1, amb.maxParalelo ?? 1);
  while (slots.length < max) novoSlot(amb);
  await Promise.allSettled(slots.map((x) => x.pronto));
}

export async function encerrarOcrLocal() {
  const atuais = slots.splice(0, slots.length);
  for (const x of atuais) {
    const c = await x.pronto.catch(() => null);
    await Promise.all([c?.geral?.terminate?.(), c?.digitos?.terminate?.()]);
  }
}

// Lê 3x (3 ampliações) a região [x0,y0,largura,altura] (coordenadas do
// render base) re-renderizada direto do PDF; devolve as leituras que
// casaram `formato` (1º token da linha).
async function lerRegiao(
  amb: AmbienteOcr,
  digitos: any,
  pagina: any,
  escalaBase: number,
  regiao: { x0: number; y0: number; w: number; h: number },
  alturaLetra: number,
  formato: RegExp,
  opcoes?: { lista?: string; extrair?: (texto: string) => string | null },
): Promise<(string | null)[]> {
  if (opcoes?.lista) await digitos.setParameters({ tessedit_char_whitelist: opcoes.lista });
  try {
    return await lerRegiaoComLista(amb, digitos, pagina, escalaBase, regiao, alturaLetra, formato, opcoes);
  } finally {
    if (opcoes?.lista) await digitos.setParameters({ tessedit_char_whitelist: LISTA_DIGITOS }); // volta ao padrão (só dígitos e "/")
  }
}

async function lerRegiaoComLista(
  amb: AmbienteOcr,
  digitos: any,
  pagina: any,
  escalaBase: number,
  regiao: { x0: number; y0: number; w: number; h: number },
  alturaLetra: number,
  formato: RegExp,
  opcoes?: { lista?: string; extrair?: (texto: string) => string | null },
): Promise<(string | null)[]> {
  const k0 = Math.min(5, Math.max(1, ALTURA_LETRA_ALVO / alturaLetra));
  const leituras: (string | null)[] = [];
  for (const k of [k0, k0 * 1.4, k0 * 1.8]) {
    const W = Math.round(regiao.w * k);
    const H = Math.round(regiao.h * k);
    const canvas = amb.criarCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    const viewport = pagina.getViewport({
      scale: escalaBase * k,
      offsetX: -regiao.x0 * k,
      offsetY: -regiao.y0 * k,
    });
    await pagina.render({ canvasContext: ctx, viewport }).promise;
    paraCinza(ctx, W, H);
    const { data } = await digitos.recognize(amb.paraImagem(canvas));
    const texto = String(data?.text ?? "");
    leituras.push(opcoes?.extrair ? opcoes.extrair(texto) : (texto.split(/\s+/).find((t: string) => formato.test(t)) ?? null));
    canvas.width = 0;
    canvas.height = 0;
  }
  return leituras;
}

// [2026-12] Palavra que o OCR GERAL achou logo ABAIXO de um rótulo ("Código" / "Vencimento") e tem o formato esperado. O OCR geral
// do cabeçalho costuma ler certo mesmo quando a releitura por região (caixa alta demais, com a linha de baixo junto) falha --
// caso real: faturas impressas de navegador ("Microsoft: Print To PDF"). Nunca é aceita sozinha: ver confirmarPalavra.
function candidatoAbaixo(palavras: Palavra[], rot: Palavra, formato: RegExp): Palavra | null {
  const hR = rot.bbox.y1 - rot.bbox.y0;
  const achadas = palavras
    .filter(
      (p) =>
        formato.test(p.text) &&
        p.bbox.y0 >= rot.bbox.y0 + hR * 0.5 &&
        p.bbox.y0 <= rot.bbox.y1 + hR * 4 &&
        p.bbox.x0 >= rot.bbox.x0 - hR * 1.5 &&
        p.bbox.x0 <= rot.bbox.x1 + hR * 1.5,
    )
    .sort((a, b) => a.bbox.y0 - b.bbox.y0);
  return achadas[0] ?? null;
}

// Relê SÓ a caixa da palavra (3 ampliações, só dígitos e "/") e só confirma se >= 2 leituras forem IGUAIS à do OCR geral:
// duas fontes independentes concordando. Na dúvida, null -- valor errado casa com a pessoa/mês errados, é pior que nenhum.
async function confirmarPalavra(
  amb: AmbienteOcr,
  digitos: any,
  pagina: any,
  escalaBase: number,
  palavra: Palavra,
  formato: RegExp,
  opcoes?: { lista?: string; extrair?: (texto: string) => string | null; normalizar?: (t: string) => string },
): Promise<string | null> {
  const { x0, y0, x1, y1 } = palavra.bbox;
  const h = y1 - y0;
  const pad = Math.max(4, h * 0.35);
  const leituras = await lerRegiao(
    amb,
    digitos,
    pagina,
    escalaBase,
    { x0: Math.max(0, x0 - pad), y0: Math.max(0, y0 - pad), w: x1 - x0 + 2 * pad, h: h + 2 * pad },
    h,
    formato,
    opcoes,
  );
  const alvo = opcoes?.normalizar ? opcoes.normalizar(palavra.text) : palavra.text;
  const iguais = leituras.filter((l) => l === alvo).length;
  return iguais >= 2 ? alvo : null;
}

async function lerPagina(amb: AmbienteOcr, pagina: any, { geral, digitos }: ConjuntoOcr): Promise<CamposOcrLocal | null> {
  const escalaBase = LARGURA_RENDER / pagina.getViewport({ scale: 1 }).width;
  const vp = pagina.getViewport({ scale: escalaBase });
  const W = Math.ceil(vp.width);
  const H = Math.ceil(vp.height * FRACAO_TOPO);
  const topo = amb.criarCanvas(W, H);
  const ctx = topo.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, H);
  await pagina.render({ canvasContext: ctx, viewport: vp }).promise; // canvas só tem o topo: o resto é cortado
  paraCinza(ctx, W, H);

  try {
    let { data } = await geral.recognize(amb.paraImagem(topo), {}, { blocks: true, text: true });
    let palavras = palavrasDe(data);
    const ehRotuloCodigo = (p: Palavra) => /^c[óo6]d(igo)?:?$/i.test(p.text);
    if (!palavras.some(ehRotuloCodigo)) {
      await geral.setParameters({ tessedit_pageseg_mode: amb.PSM.SPARSE_TEXT });
      try {
        ({ data } = await geral.recognize(amb.paraImagem(topo), {}, { blocks: true, text: true }));
        palavras = palavrasDe(data);
      } finally {
        await geral.setParameters({ tessedit_pageseg_mode: amb.PSM.AUTO });
      }
    }
    const rotulo = palavras.find(ehRotuloCodigo);
    if (!rotulo) return null;

    const b = rotulo.bbox;
    const hR = b.y1 - b.y0;
    const wR = b.x1 - b.x0;
    const naMesmaFaixa = (p: Palavra) => Math.abs(p.bbox.y0 - b.y0) < hR * 1.5;
    const rotVenc = palavras.find(
      (p) => /^venc/i.test(p.text) && p.bbox.x0 > b.x1 && naMesmaFaixa(p),
    );
    const rotValor = rotVenc
      ? palavras.find(
          (p) => /^valor/i.test(p.text) && p.bbox.x0 > rotVenc.bbox.x1 && naMesmaFaixa(p),
        )
      : undefined;

    const y0 = Math.max(0, Math.round(b.y1 - hR * 0.25));
    const altura = Math.round(hR * 2.6);
    const x0 = Math.max(0, b.x0 - hR);
    const larguraCodigo = rotVenc
      ? Math.max(wR * 2, rotVenc.bbox.x0 - x0 - hR * 0.3)
      : Math.min(W - x0, wR * 5);
    const FORMATO_CODIGO = /^\d{2,4}\/\d{6,12}$/;
    let codigo = consenso(
      await lerRegiao(
        amb,
        digitos,
        pagina,
        escalaBase,
        { x0, y0, w: larguraCodigo, h: altura },
        hR,
        FORMATO_CODIGO,
      ),
    );
    // Releitura por região falhou: tenta a palavra que o OCR geral achou abaixo do rótulo, confirmada por releitura da própria caixa.
    if (!codigo) {
      const cand = candidatoAbaixo(palavras, rotulo, FORMATO_CODIGO);
      if (cand) codigo = await confirmarPalavra(amb, digitos, pagina, escalaBase, cand, FORMATO_CODIGO);
    }
    if (!codigoPlausivel(codigo)) codigo = null;

    // Vencimento: logo abaixo do rótulo "Vencimento" (a data é maior que o
    // rótulo, ~2x a largura dele). Sem o rótulo (OCR embaralhou), a data fica
    // na mesma faixa, logo depois do código (~2,3 larguras de "Código").
    // A leitura procura o padrão dd/mm/aaaa DENTRO do texto, então sobra de
    // código ou de valor nas bordas do recorte não atrapalha.
    let vencimento: string | null = null;
    const regiaoVenc = rotVenc
      ? {
          x0: Math.max(0, rotVenc.bbox.x0 - hR * 0.3),
          // Base = a menor das duas (Código / Vencimento): a caixa do rótulo
          // varia de altura entre boletos e cortava o topo da data.
          y0: Math.max(0, Math.round(Math.min(rotVenc.bbox.y1, b.y1) - hR * 0.15)),
          w: Math.min(
            (rotVenc.bbox.x1 - rotVenc.bbox.x0) * 2.2,
            rotValor ? rotValor.bbox.x0 - rotVenc.bbox.x0 : Number.POSITIVE_INFINITY,
          ),
          h: Math.round(hR * 2.8),
        }
      : {
          x0: b.x0 + wR * 2.3,
          y0: Math.max(0, Math.round(b.y1 - hR * 0.15)),
          w: Math.min(W - b.x0 - wR * 2.3, wR * 5),
          h: Math.round(hR * 2.8),
        };
    if (regiaoVenc.w > hR) {
      const leituras = await lerRegiao(
        amb,
        digitos,
        pagina,
        escalaBase,
        regiaoVenc,
        hR * 1.8,
        /\d{2}\/\d{2}\/\d{4}/,
      );
      // Data errada é perigosa (casaria com a linha de OUTRO mês do mesmo
      // cliente na planilha) -- regra mais dura que a do código: as 3
      // leituras iguais, OU 2 iguais e a mesma data aparecendo também no OCR
      // geral do cabeçalho (fonte independente). Visto nos testes: 2 de 3
      // leituras deram "25/02/2026" num boleto de 25/09/2026.
      const datas = leituras.map((l) => /\d{2}\/\d{2}\/\d{4}/.exec(l ?? "")?.[0] ?? null);
      const escolhida = consenso(datas);
      const votos = datas.filter((d) => d === escolhida).length;
      const datasGerais = new Set(
        [...String(data?.text ?? "").matchAll(/(\d\s?\d)\s?\/\s?(\d\s?\d)\s?\/\s?(\d{4})/g)].map(
          (m) => `${m[1]!.replace(/\s/g, "")}/${m[2]!.replace(/\s/g, "")}/${m[3]}`,
        ),
      );
      if (escolhida && (votos === 3 || datasGerais.has(escolhida)))
        vencimento = dataValidaOcr(escolhida);
    }
    // Mesma ideia do Código: a data que o OCR geral achou abaixo de "Vencimento", confirmada por releitura da própria caixa.
    if (!vencimento && rotVenc) {
      const FORMATO_DATA = /^\d{2}\/\d{2}\/\d{4}$/;
      const cand = candidatoAbaixo(palavras, rotVenc, FORMATO_DATA);
      if (cand) {
        const confirmada = await confirmarPalavra(amb, digitos, pagina, escalaBase, cand, FORMATO_DATA);
        if (confirmada) vencimento = dataValidaOcr(confirmada);
      }
    }

    const linha =
      String(data?.text ?? "")
        .split("\n")
        .find((l: string) => /c[óo]d/i.test(l)) ?? "";
    const antes = linha
      .split(/c[óo]d(?:igo)?/i)[0]!
      .replace(/\s+/g, " ")
      .trim();
    // ("' ADRIANO ..." -- sobra de borda/ruído antes do nome: tira tudo que não é letra no começo)
    const antesLimpo = antes.replace(/^[^A-Za-zÀ-ÿ]+/, "");
    const nome = /^[A-Za-zÀ-ÿ'. ]{5,}$/.test(antesLimpo) && antesLimpo.split(" ").length >= 2 ? antesLimpo : null;

    // CPF NÃO é lido: testado em 17 PDFs, o OCR confunde '7' com '1' no CPF (ex.: 271.786.028-21 virava 271.186.028-21) e a releitura da
    // caixa repete o MESMO erro (erro sistemático da fonte, não aleatório) -- um CPF errado guardado é pior que nenhum. Casamento da
    // planilha não precisa dele (OS + vencimento exatos).

    // Valor da fatura: palavra no formato "93,24" / "1.234,56" abaixo do rótulo "Valor" (à direita de "Vencimento"), confirmada relendo a caixa.
    let valor: string | null = null;
    if (rotValor) {
      const FORMATO_VALOR = /^\d{1,3}(\.\d{3})*,\d{2}$/;
      const cand = candidatoAbaixo(palavras, rotValor, FORMATO_VALOR);
      if (cand)
        valor = await confirmarPalavra(amb, digitos, pagina, escalaBase, cand, FORMATO_VALOR, {
          lista: "0123456789,.",
          extrair: (t) => t.split(/\s+/).find((x: string) => FORMATO_VALOR.test(x)) ?? null,
        });
      // O valor é impresso em letra GRANDE e negrito: o OCR geral (modo página) muitas vezes nem o lista como palavra. Nesse caso lê a
      // caixa logo abaixo do rótulo "Valor" 3x (só dígitos, "," e ".") e exige >= 2 leituras iguais.
      if (!valor) {
        const wV = rotValor.bbox.x1 - rotValor.bbox.x0;
        const hV = rotValor.bbox.y1 - rotValor.bbox.y0;
        const x0V = Math.max(0, rotValor.bbox.x0 - hV * 0.6);
        valor = consenso(
          await lerRegiao(
            amb,
            digitos,
            pagina,
            escalaBase,
            { x0: x0V, y0: Math.max(0, rotValor.bbox.y1 - hV * 0.15), w: Math.min(W - x0V, wV * 3.5), h: Math.round(hV * 3.4) },
            hV * 2.2,
            FORMATO_VALOR,
            { lista: "0123456789,.", extrair: (t) => t.split(/\s+/).find((x: string) => FORMATO_VALOR.test(x)) ?? null },
          ),
        );
      }
    }

    return { codigo, vencimento, nome, valor };
  } finally {
    topo.width = 0;
    topo.height = 0;
  }
}

// Páginas 1..3 até achar o Código. Erro de LEITURA numa página vira null; já a falha em CARREGAR o OCR (modelo/WASM indisponível)
// lança -- quem chama registra "ocr_local_indisponivel" em vez de achar que o PDF simplesmente não tinha Código.
export function lerCabecalhoPorOcr(doc: any, amb: AmbienteOcr): Promise<CamposOcrLocal | null> {
  return comConjunto(amb, (c) => lerCabecalhoPorOcrAgora(doc, amb, c));
}

async function lerCabecalhoPorOcrAgora(doc: any, amb: AmbienteOcr, conjunto: ConjuntoOcr): Promise<CamposOcrLocal | null> {
  // [2026-12] Junta as páginas (1ª leitura de cada campo vale): a 1ª página pode ser folheto, e as seguintes da fatura têm um
  // cabeçalho resumido só com o Código ("Cliente: ... Código ... NET:") -- antes parava no 1º Código e o vencimento (que estava
  // numa página anterior/posterior) nunca era lido.
  const acc: CamposOcrLocal = { codigo: null, vencimento: null, nome: null, valor: null };
  for (let p = 1; p <= Math.min(MAX_PAGINAS, doc.numPages); p++) {
    try {
      const r = await lerPagina(amb, await doc.getPage(p), conjunto);
      if (r) {
        acc.codigo ??= r.codigo;
        acc.vencimento ??= r.vencimento;
        acc.nome ??= r.nome;
        acc.valor ??= r.valor ?? null;
      }
      if (acc.codigo && acc.vencimento) break;
    } catch (err) {
      console.warn(`[ocrLocal] página ${p} falhou:`, (err as Error).message);
    }
  }
  return acc.codigo || acc.vencimento || acc.nome ? acc : null;
}

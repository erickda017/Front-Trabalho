// Leitura do Pix "copia e cola" pelo QR Code do boleto, em Node (pdfjs + @napi-rs/canvas + jsQR).
// É a mesma estratégia do navegador (src/lib/pixExtractor.ts) e do "modo completo" do backend
// (Backend-Trabalho/src/services/extratorServidorPix.js): primeiro o canto inferior direito em escala "nativa" (render 2x + ampliação 3x,
// ideal para PDFs de impressora virtual/escaneados), depois varredura completa (canto justo, canto amplo, página inteira, em blocos).
// Aqui não há limite de RAM de 512MB nem de tempo de aba: roda com todo o rigor, em quantas threads a máquina tiver.
import jsQR from "jsqr";

function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) crc = ((crc & 0x8000) !== 0 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

// EMV/BR Code do Pix com CRC conferido (igual ao backend: jsQR decodifica "algo", isto garante que é um Pix de verdade).
export function pixValido(raw) {
  if (!raw || typeof raw !== "string") return false;
  const p = raw.trim();
  if (!p.startsWith("000201") || !p.includes("br.gov.bcb.pix")) return false;
  const m = p.match(/6304([0-9A-Fa-f]{4})$/);
  return !!m && m[1].toUpperCase() === crc16(p.slice(0, -4));
}

const REGIAO_CANTO_JUSTA = { x0: 0.45, y0: 0.55, x1: 1, y1: 1 };
const REGIAO_CANTO_AMPLA = { x0: 0.28, y0: 0.38, x1: 1, y1: 1 };
const REGIAO_PAGINA = { x0: 0, y0: 0, x1: 1, y1: 1 };
const ALVOS = { canto: [1800, 2600], ampla: [2200, 2800], inteira: [1800, 2600] };
const MAX_PAGINAS = 4;
const TIMEOUT_PAGINA_MS = 30_000;
const TILE_COLS = 3;
const TILE_ROWS = 4;
const TILE_OVERLAP = 0.4;
const TILE_MIN = 300;
const ESCALA_NATIVA = 2;
const AMPLIACAO_NATIVA = 3;

const liberar = (c) => {
  if (!c) return;
  try {
    c.width = 0;
    c.height = 0;
  } catch {
    /* noop */
  }
};

function lerQr(ctx, x0, y0, w, h) {
  if (w < 20 || h < 20) return null;
  try {
    const img = ctx.getImageData(x0, y0, w, h);
    const payload = jsQR(img.data, img.width, img.height)?.data?.trim();
    return pixValido(payload) ? payload : null;
  } catch {
    return null;
  }
}

function blocos(ctx, width, height) {
  if (width < TILE_MIN || height < TILE_MIN) return null;
  const tw = width / TILE_COLS;
  const th = height / TILE_ROWS;
  const linhas = [TILE_ROWS - 1, ...Array.from({ length: TILE_ROWS - 1 }, (_, i) => i)]; // fundo da página primeiro
  for (const l of linhas) {
    for (let c = 0; c < TILE_COLS; c++) {
      const x0 = Math.max(0, Math.floor(c * tw - tw * TILE_OVERLAP));
      const y0 = Math.max(0, Math.floor(l * th - th * TILE_OVERLAP));
      const x1 = Math.min(width, Math.ceil((c + 1) * tw + tw * TILE_OVERLAP));
      const y1 = Math.min(height, Math.ceil((l + 1) * th + th * TILE_OVERLAP));
      const pix = lerQr(ctx, x0, y0, x1 - x0, y1 - y0);
      if (pix) return pix;
    }
  }
  return null;
}

async function renderizarRegiao(pagina, regiao, alvoPx, criarCanvas) {
  const base = pagina.getViewport({ scale: 1 });
  const maiorLado = Math.max(base.width * (regiao.x1 - regiao.x0), base.height * (regiao.y1 - regiao.y0));
  const escala = Math.min(6, Math.max(0.5, alvoPx / Math.max(1, maiorLado)));
  const vp = pagina.getViewport({ scale: escala });
  const x0 = vp.width * regiao.x0;
  const y0 = vp.height * regiao.y0;
  const largura = Math.max(1, Math.ceil(vp.width * regiao.x1 - x0));
  const altura = Math.max(1, Math.ceil(vp.height * regiao.y1 - y0));
  const canvas = criarCanvas(largura, altura);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, largura, altura);
  ctx.translate(-x0, -y0);
  await pagina.render({ canvasContext: ctx, viewport: vp }).promise;
  return canvas;
}

async function regiaoComBlocos(pagina, regiao, alvos, criarCanvas) {
  for (const px of alvos) {
    const canvas = await renderizarRegiao(pagina, regiao, px, criarCanvas);
    const ctx = canvas.getContext("2d");
    const pix = lerQr(ctx, 0, 0, canvas.width, canvas.height) ?? blocos(ctx, canvas.width, canvas.height);
    liberar(canvas);
    if (pix) return pix;
  }
  return null;
}

async function cantoNativo(pagina, regiao, comBlocos, criarCanvas) {
  const vp = pagina.getViewport({ scale: ESCALA_NATIVA });
  const x0 = Math.floor(vp.width * regiao.x0);
  const y0 = Math.floor(vp.height * regiao.y0);
  const w = Math.max(1, Math.ceil(vp.width * regiao.x1) - x0);
  const h = Math.max(1, Math.ceil(vp.height * regiao.y1) - y0);
  const origem = criarCanvas(w, h);
  const co = origem.getContext("2d");
  co.fillStyle = "#ffffff";
  co.fillRect(0, 0, w, h);
  co.translate(-x0, -y0);
  await pagina.render({ canvasContext: co, viewport: vp }).promise;
  const ampliado = criarCanvas(w * AMPLIACAO_NATIVA, h * AMPLIACAO_NATIVA);
  const ca = ampliado.getContext("2d");
  ca.imageSmoothingEnabled = true;
  ca.imageSmoothingQuality = "high";
  ca.drawImage(origem, 0, 0, w, h, 0, 0, ampliado.width, ampliado.height);
  liberar(origem);
  const pix = lerQr(ca, 0, 0, ampliado.width, ampliado.height) ?? (comBlocos ? blocos(ca, ampliado.width, ampliado.height) : null);
  liberar(ampliado);
  return pix;
}

const comTimeout = (p, ms) => Promise.race([p, new Promise((ok) => setTimeout(() => ok(null), ms))]);

/** Procura o Pix (QR) nas primeiras páginas do documento pdfjs. Devolve { pixCopiaCola, pagina, origem } ou null. */
export async function extrairPixDoDocumento(doc, criarCanvas) {
  const total = Math.min(doc.numPages, MAX_PAGINAS);
  const comPagina = async (i, fn, tolerante) => {
    let pagina = null;
    try {
      pagina = await doc.getPage(i + 1);
      return await comTimeout(fn(pagina), TIMEOUT_PAGINA_MS);
    } catch (err) {
      if (!tolerante) throw err;
      return null;
    } finally {
      try {
        pagina?.cleanup();
      } catch {
        /* noop */
      }
    }
  };
  // Passadas da mais barata para a mais cara, sempre em TODAS as páginas antes de subir de nível: a página 1 costuma ser um folheto
  // sem Pix (a fatura real começa na 2) e varrer em blocos nela gastava ~1,5 s por PDF à toa. O resultado final é o mesmo do navegador.
  const passadas = [
    // 1) leitura direta do canto, escala nativa (sem blocos)
    (pagina, i) => (async () => {
      for (const [regiao, origem] of [[REGIAO_CANTO_JUSTA, "canto"], [REGIAO_CANTO_AMPLA, "canto-ampliado"]]) {
        const pix = await cantoNativo(pagina, regiao, false, criarCanvas);
        if (pix) return { pixCopiaCola: pix, pagina: i + 1, origem: `${origem}-nativo` };
      }
      return null;
    })(),
    // 2) canto justo em escala nativa, varrendo em blocos (dois QRs colados)
    (pagina, i) => (async () => {
      const pix = await cantoNativo(pagina, REGIAO_CANTO_JUSTA, true, criarCanvas);
      return pix ? { pixCopiaCola: pix, pagina: i + 1, origem: "canto-nativo-blocos" } : null;
    })(),
    // 3) varredura completa em várias resoluções (boletos fora do padrão)
    (pagina, i) => (async () => {
      for (const [regiao, alvos, origem] of [
        [REGIAO_CANTO_JUSTA, ALVOS.canto, "canto"],
        [REGIAO_CANTO_AMPLA, ALVOS.ampla, "canto-ampliado"],
        [REGIAO_PAGINA, ALVOS.inteira, "pagina-inteira"],
      ]) {
        const pix = await regiaoComBlocos(pagina, regiao, alvos, criarCanvas);
        if (pix) return { pixCopiaCola: pix, pagina: i + 1, origem };
      }
      return null;
    })(),
  ];
  for (let n = 0; n < passadas.length; n++) {
    for (let i = 0; i < total; i++) {
      const r = await comPagina(i, (pagina) => passadas[n](pagina, i), n < passadas.length - 1);
      if (r) return r;
    }
  }
  return null;
}

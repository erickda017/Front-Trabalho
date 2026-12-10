// Extrator local de faturas: lê centenas de PDFs no seu PC, com todos os núcleos, e manda o resultado para o site
// (mesmas rotas que a tela /pix usa) -- depois é só clicar em "Atualizar Pix" na planilha.
//
//   node --experimental-strip-types servidor.mjs        (ou iniciar.bat / iniciar.sh)
//
// Só escuta em 127.0.0.1 (nada sai do seu PC a não ser o que vai para o SEU site, com o SEU login).
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { availableParallelism, freemem, totalmem } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import JSZip from "jszip";
import { criarSite } from "./lib/site.mjs";
import { casarClientePorArquivo } from "../src/lib/clienteMatch.ts";

const aqui = dirname(fileURLToPath(import.meta.url));
const PORTA = Number(process.env.EXTRATOR_PORTA || 4010);
const DADOS = process.env.EXTRATOR_DADOS || join(aqui, "dados");
const ENTRADA = join(DADOS, "entrada");
const ARQ_CONFIG = join(DADOS, "config.json");
const ARQ_ENVIADOS = join(DADOS, "enviados.json");
const TIMEOUT_LEITURA_MS = 4 * 60_000;
mkdirSync(ENTRADA, { recursive: true });

const nucleos = availableParallelism();
const memGb = totalmem() / 1024 ** 3;
// Cada leitor = 1 thread do PDF + 2 do OCR (~700MB). Medido num PC de 4 núcleos: 1 leitor 88s, 2 = 49s, 3 = 31s, 4 = 29s para 17 PDFs
// (escala quase linear até ~núcleos-1). Deixa 1 núcleo livre para o sistema/navegador e respeita a RAM livre.
const sugestaoThreads = Math.max(1, Math.min(nucleos - 1, Math.floor(freemem() / 1024 ** 3 / 0.7), 16));

// ---------- configuração (não guarda senha) ----------
function lerEnv(arq) {
  const out = {};
  try {
    for (const linha of readFileSync(arq, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(linha);
      if (m && !linha.trim().startsWith("#")) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* sem arquivo */
  }
  return out;
}
const envFront = { ...lerEnv(join(aqui, "..", ".env")), ...lerEnv(join(aqui, ".env")) };
let config = { api: envFront.VITE_API_URL || "", supabase: envFront.VITE_SUPABASE_URL || "", anon: envFront.VITE_SUPABASE_ANON_KEY || "", email: "" };
try {
  config = { ...config, ...JSON.parse(readFileSync(ARQ_CONFIG, "utf8")) };
} catch {
  /* primeira vez */
}
const salvarConfig = () => writeFileSync(ARQ_CONFIG, JSON.stringify(config, null, 2));

const site = criarSite();
site.configurar(config);

// ---------- o que já foi enviado (permite parar e continuar depois, sem duplicar) ----------
let enviados = {};
try {
  enviados = JSON.parse(readFileSync(ARQ_ENVIADOS, "utf8"));
} catch {
  /* nada enviado ainda */
}
let gravandoEnviados = null;
const salvarEnviados = () => {
  clearTimeout(gravandoEnviados);
  gravandoEnviados = setTimeout(() => writeFile(ARQ_ENVIADOS, JSON.stringify(enviados)).catch(() => {}), 400);
};

// ---------- estado do trabalho ----------
let seq = 0;
const E = {
  fase: "ocioso", // ocioso | rodando | pausado | concluido
  itens: [],
  opcoes: { threads: sugestaoThreads, pularEnviados: true, anexarPdf: true, soExtrair: false },
  inicio: 0,
  fim: 0,
  aviso: "",
  clientes: null,
};
let threads = [];
let pausado = false;
let parar = false;
let enviandoAgora = false;

const tocar = (it, campos) => {
  Object.assign(it, campos);
  it.seq = ++seq;
};
const chaveDe = (it) => `${it.hash}:${it.nome.toLowerCase()}`;

async function hashDe(caminho) {
  return createHash("sha1").update(await readFile(caminho)).digest("hex");
}

// ---------- descobrir os PDFs ----------
function listarPdfs(pasta, saida = []) {
  for (const nome of readdirSync(pasta)) {
    if (nome.startsWith(".") || nome === "__MACOSX") continue;
    const caminho = join(pasta, nome);
    let st;
    try {
      st = statSync(caminho);
    } catch {
      continue;
    }
    if (st.isDirectory()) listarPdfs(caminho, saida);
    else if (extname(nome).toLowerCase() === ".pdf") saida.push({ caminho, tamanho: st.size });
    else if (extname(nome).toLowerCase() === ".zip") saida.push({ caminho, tamanho: st.size, zip: true });
  }
  return saida;
}

async function expandirZip(caminhoZip) {
  const destino = join(ENTRADA, `zip-${Date.now()}-${basename(caminhoZip, ".zip").replace(/[^\w.-]+/g, "_").slice(0, 40)}`);
  mkdirSync(destino, { recursive: true });
  const zip = await JSZip.loadAsync(readFileSync(caminhoZip));
  const saida = [];
  let n = 0;
  for (const [caminho, entrada] of Object.entries(zip.files)) {
    if (entrada.dir || !caminho.toLowerCase().endsWith(".pdf") || caminho.includes("__MACOSX")) continue;
    const arq = join(destino, `${String(++n).padStart(4, "0")}__${basename(caminho).replace(/[\\/:*?"<>|]+/g, "_")}`);
    writeFileSync(arq, await entrada.async("nodebuffer"));
    saida.push({ caminho: arq, tamanho: statSync(arq).size, nomeOriginal: basename(caminho) });
  }
  return saida;
}

async function adicionarFonte(caminhoOuUpload) {
  if (E.fase === "rodando" || E.fase === "pausado") throw new Error("Já existe uma extração em andamento. Pare ou espere terminar para adicionar mais PDFs.");
  const bruto = caminhoOuUpload === "__upload__" ? ENTRADA : resolve(String(caminhoOuUpload || "").trim().replace(/^["']|["']$/g, ""));
  if (!existsSync(bruto)) throw new Error(`Não encontrei: ${bruto}`);
  const achados = statSync(bruto).isDirectory() ? listarPdfs(bruto) : [{ caminho: bruto, tamanho: statSync(bruto).size, zip: extname(bruto).toLowerCase() === ".zip" }];
  const final = [];
  for (const a of achados) {
    if (a.zip) {
      final.push(...(await expandirZip(a.caminho)));
      if (a.caminho.startsWith(ENTRADA)) rmSync(a.caminho, { force: true }); // cópia nossa (veio do navegador): já expandida
    } else if (extname(a.caminho).toLowerCase() === ".pdf") final.push(a);
  }
  if (!final.length) throw new Error("Nenhum PDF encontrado nesse caminho.");
  // A lista ACUMULA: dá para adicionar PDFs de várias pastas antes de iniciar. Repetidos (mesmo caminho, ou mesmo conteúdo+nome) são ignorados.
  const caminhos = new Set(E.itens.map((i) => i.caminho));
  const vistos = new Set(E.itens.map((i) => `${i.hash}:${i.nome.toLowerCase()}`));
  let id = E.itens.reduce((m, i) => Math.max(m, i.id), -1) + 1;
  let adicionados = 0;
  let repetidos = 0;
  for (const a of final.sort((x, y) => x.caminho.localeCompare(y.caminho))) {
    if (caminhos.has(a.caminho)) {
      if (caminhoOuUpload !== "__upload__") repetidos++; // na pasta de uploads, o que já entrou antes não conta como "repetido" desta vez
      continue;
    }
    // PDFs enviados pelo navegador guardam o nome original depois de "__"; zips também.
    const nome = a.nomeOriginal || basename(a.caminho).replace(/^\d{4}__/, "").replace(/^up\d+__/, "");
    const hash = await hashDe(a.caminho);
    if (vistos.has(`${hash}:${nome.toLowerCase()}`)) {
      repetidos++;
      continue;
    }
    vistos.add(`${hash}:${nome.toLowerCase()}`);
    caminhos.add(a.caminho);
    E.itens.push({ id: id++, nome, caminho: a.caminho, tamanho: a.tamanho, hash, situacao: "fila", detalhe: "", dados: null, ms: 0, seq: ++seq });
    adicionados++;
  }
  if (E.fase === "concluido") E.fase = "ocioso"; // novo lote em espera; "Iniciar" processa só o que está na fila
  E.aviso = "";
  return { ...resumoFonte(), adicionados, repetidos };
}

function limparLista() {
  if (E.fase === "rodando" || E.fase === "pausado") throw new Error("Pare a extração antes de limpar a lista.");
  E.itens = [];
  E.fase = "ocioso";
  E.inicio = E.fim = 0;
  E.clientes = null;
  seq++;
  rmSync(ENTRADA, { recursive: true, force: true });
  mkdirSync(ENTRADA, { recursive: true });
}

const resumoFonte = () => ({ total: E.itens.length, naFila: E.itens.filter((i) => i.situacao === "fila").length, bytes: E.itens.reduce((s, i) => s + i.tamanho, 0), jaEnviados: E.itens.filter((i) => enviados[chaveDe(i)]).length });

// ---------- leitura (pool de threads) ----------
function criarThread() {
  const w = new Worker(new URL("./lib/thread.mjs", import.meta.url), { execArgv: process.execArgv, stdout: true, stderr: true });
  w.stdout.resume(); // o Tesseract escreve "Estimating resolution..." no stdout; descarta
  w.stderr.resume();
  const t = { w, pronta: false, item: null, timer: null };
  w.on("message", (m) => {
    if (m.tipo === "pronto") {
      t.pronta = true;
      return puxar(t);
    }
    clearTimeout(t.timer);
    const it = t.item;
    t.item = null;
    if (it) concluirLeitura(it, m.resultado);
    puxar(t);
  });
  const cair = (motivo) => {
    clearTimeout(t.timer);
    const it = t.item;
    t.item = null;
    if (it) concluirLeitura(it, { ok: false, erro: motivo, ms: 0 });
    const i = threads.indexOf(t);
    if (i >= 0) threads.splice(i, 1);
    if (!parar && E.fase === "rodando" && E.itens.some((x) => x.situacao === "fila")) {
      threads.push(criarThread());
    } else fimDeLeituraSePossivel();
  };
  w.on("error", (e) => cair(`Falha na leitura: ${e.message}`));
  w.on("exit", () => {
    if (threads.includes(t)) cair("A leitura foi interrompida");
  });
  threads.push(t);
  return t;
}

function puxar(t) {
  if (!t.pronta || t.item) return;
  if (parar || pausado || E.fase !== "rodando") return fimDeLeituraSePossivel();
  const it = E.itens.find((x) => x.situacao === "fila");
  if (!it) {
    t.w.postMessage({ tipo: "encerrar" });
    return fimDeLeituraSePossivel();
  }
  t.item = it;
  tocar(it, { situacao: "lendo", detalhe: "" });
  it.t0 = Date.now();
  t.timer = setTimeout(() => {
    t.w.terminate(); // dispara "exit" -> cair()
  }, TIMEOUT_LEITURA_MS);
  t.w.postMessage({ id: it.id, caminho: it.caminho, nome: it.nome });
}

function concluirLeitura(it, r) {
  if (!r.ok) {
    tocar(it, { situacao: "erro_leitura", detalhe: r.erro || "Não consegui ler o PDF", ms: r.ms });
  } else {
    tocar(it, {
      situacao: "lido",
      detalhe: "",
      ms: r.ms,
      dados: {
        pixCopiaCola: r.pixCopiaCola,
        valor: r.valor,
        vencimento: r.vencimento,
        linhaDigitavel: r.linhaDigitavel,
        codigo: r.codigo,
        nome: r.nome,
        cpf: r.cpf,
        leituraMotivo: r.leituraMotivo,
      },
    });
  }
  iniciarEnvio();
  fimDeLeituraSePossivel();
}

function fimDeLeituraSePossivel() {
  const lendo = E.itens.some((i) => i.situacao === "lendo");
  const fila = E.itens.some((i) => i.situacao === "fila");
  if (!lendo && (!fila || parar)) {
    for (const t of threads.splice(0)) t.w.terminate();
  }
  verificarConclusao();
}

// ---------- envio ao site ----------
async function prepararClientes() {
  if (E.opcoes.soExtrair || E.clientes) return;
  if (!site.conectado()) throw new Error("Entre com seu e-mail e senha do site antes de iniciar (ou marque \"Só extrair\").");
  E.clientes = await site.listarClientes();
}

async function enviarUm(it) {
  const d = it.dados;
  const cliente = E.clientes ? casarClientePorArquivo(it.nome, E.clientes) : null; // mesma regra do site (nome do arquivo x nome do cliente)
  if (!d.pixCopiaCola && !cliente) {
    return tocar(it, { situacao: "sem_pix", detalhe: "Pix não encontrado no PDF e nenhum cliente cadastrado com esse nome." });
  }
  tocar(it, { situacao: "enviando" });
  // Igual ao site: primeiro guarda o PDF no cliente casado, depois grava a extração.
  if (cliente && E.opcoes.anexarPdf) {
    await site.anexarPdf(cliente.id, new Uint8Array(await readFile(it.caminho)), it.nome, d.pixCopiaCola ? d : {});
  }
  if (!d.pixCopiaCola) {
    return tocar(it, { situacao: "sem_pix", detalhe: `Pix não encontrado no PDF${E.opcoes.anexarPdf ? "; o PDF foi anexado ao cliente " + cliente.nome : ""}.`, cliente: cliente?.nome || "" });
  }
  await site.salvarPix({
    pixCopiaCola: d.pixCopiaCola,
    valor: d.valor,
    vencimento: d.vencimento,
    linhaDigitavel: d.linhaDigitavel,
    arquivo: it.nome,
    clienteId: cliente?.id,
    codigo: d.codigo,
    nome: d.nome,
    cpf: d.cpf,
    leituraMotivo: d.leituraMotivo,
  });
  enviados[chaveDe(it)] = { quando: new Date().toISOString(), arquivo: it.nome };
  salvarEnviados();
  tocar(it, { situacao: "enviado", detalhe: cliente ? `Cliente: ${cliente.nome}` : "Sem cliente cadastrado com esse nome (a extração fica na lista /pix para vincular)", cliente: cliente?.nome || "" });
}

async function iniciarEnvio() {
  if (enviandoAgora || E.opcoes.soExtrair || pausado || parar) return;
  enviandoAgora = true;
  try {
    for (;;) {
      if (parar || pausado) break;
      const it = E.itens.find((x) => x.situacao === "lido");
      if (!it) break;
      try {
        await enviarUm(it);
      } catch (err) {
        tocar(it, { situacao: "erro_envio", detalhe: String(err.message || err).slice(0, 300) });
      }
    }
  } finally {
    enviandoAgora = false;
    verificarConclusao();
  }
}

function verificarConclusao() {
  if (E.fase !== "rodando") return;
  const pendente = E.itens.some((i) => ["fila", "lendo", "enviando"].includes(i.situacao) || (i.situacao === "lido" && !E.opcoes.soExtrair));
  if (pendente && !parar) return;
  E.fase = "concluido";
  E.fim = Date.now();
}

// ---------- ações ----------
async function iniciar(opcoes) {
  if (E.fase === "rodando" || E.fase === "pausado") throw new Error("Já está rodando.");
  if (!E.itens.length) throw new Error("Escolha a pasta (ou os PDFs) primeiro.");
  E.opcoes = {
    threads: Math.max(1, Math.min(Number(opcoes.threads) || sugestaoThreads, 32)),
    pularEnviados: opcoes.pularEnviados !== false,
    anexarPdf: opcoes.anexarPdf !== false,
    soExtrair: !!opcoes.soExtrair,
  };
  E.clientes = null;
  E.aviso = "";
  await prepararClientes(); // falha cedo se não estiver logado
  for (const it of E.itens) {
    if (E.opcoes.pularEnviados && enviados[chaveDe(it)] && it.situacao === "fila") tocar(it, { situacao: "ja_enviado", detalhe: "Já foi enviado ao site numa execução anterior" });
    else if (it.situacao === "ja_enviado" && !E.opcoes.pularEnviados && enviados[chaveDe(it)]) tocar(it, { situacao: "fila", detalhe: "" });
  }
  parar = false;
  pausado = false;
  E.fase = "rodando";
  E.inicio = Date.now();
  E.fim = 0;
  const n = Math.min(E.opcoes.threads, Math.max(1, E.itens.filter((i) => i.situacao === "fila").length));
  for (let i = 0; i < n; i++) criarThread();
  verificarConclusao();
}

function pausar() {
  if (E.fase !== "rodando") return;
  pausado = true;
  E.fase = "pausado";
}
function continuar() {
  if (E.fase !== "pausado") return;
  pausado = false;
  E.fase = "rodando";
  if (!threads.length && E.itens.some((i) => i.situacao === "fila")) for (let i = 0; i < E.opcoes.threads; i++) criarThread();
  for (const t of threads) puxar(t);
  iniciarEnvio();
}
function pararTudo() {
  parar = true;
  pausado = false;
  for (const t of threads.splice(0)) {
    clearTimeout(t.timer);
    if (t.item) tocar(t.item, { situacao: "fila", detalhe: "Interrompido" });
    t.w.terminate();
  }
  for (const it of E.itens) if (it.situacao === "enviando") tocar(it, { situacao: "lido" });
  E.fase = E.itens.some((i) => i.situacao !== "fila") ? "concluido" : "ocioso";
  E.fim = Date.now();
}

async function enviarLidos(opcoes = {}) {
  if (E.fase === "rodando" || E.fase === "pausado") throw new Error("Aguarde a extração terminar.");
  if (opcoes.anexarPdf !== undefined) E.opcoes.anexarPdf = !!opcoes.anexarPdf;
  E.opcoes.soExtrair = false;
  E.clientes = null;
  await prepararClientes();
  const falhas = E.itens.filter((i) => i.situacao === "erro_envio" || i.situacao === "lido");
  if (!falhas.length) throw new Error("Não há nada pendente de envio.");
  for (const it of falhas) tocar(it, { situacao: "lido", detalhe: "" });
  parar = false;
  pausado = false;
  E.fase = "rodando";
  E.fim = 0;
  iniciarEnvio();
}

function reler() {
  if (E.fase === "rodando" || E.fase === "pausado") throw new Error("Aguarde a extração terminar.");
  for (const it of E.itens) if (it.situacao === "erro_leitura") tocar(it, { situacao: "fila", detalhe: "" });
}

// ---------- estado para a tela ----------
function visao(desde) {
  const cont = {};
  let somaMs = 0;
  let lidos = 0;
  for (const it of E.itens) {
    cont[it.situacao] = (cont[it.situacao] || 0) + 1;
    if (it.ms && it.dados) {
      somaMs += it.ms;
      lidos++;
    }
  }
  const prontos = E.itens.filter((i) => !["fila", "lendo"].includes(i.situacao)).length;
  const agora = E.fim || Date.now();
  const decorrido = E.inicio ? (agora - E.inicio) / 1000 : 0;
  const lidosNaSessao = E.itens.filter((i) => i.situacao !== "fila" && i.situacao !== "lendo" && i.situacao !== "ja_enviado").length;
  const porMin = decorrido > 5 ? (lidosNaSessao / decorrido) * 60 : 0;
  const faltam = (cont.fila || 0) + (cont.lendo || 0);
  const comCodigo = E.itens.filter((i) => i.dados?.codigo).length;
  const comVenc = E.itens.filter((i) => i.dados?.vencimento).length;
  const comPix = E.itens.filter((i) => i.dados?.pixCopiaCola).length;
  return {
    seq,
    fase: E.fase,
    opcoes: E.opcoes,
    aviso: E.aviso,
    total: E.itens.length,
    prontos,
    contadores: cont,
    lidos,
    comCodigo,
    comVenc,
    comPix,
    decorrido,
    porMin,
    restanteSeg: porMin > 0 && faltam ? Math.round((faltam / porMin) * 60) : 0,
    msMedio: lidos ? Math.round(somaMs / lidos) : 0,
    conectado: site.conectado(),
    itens: E.itens
      .filter((i) => i.seq > desde)
      .map((i) => ({ id: i.id, nome: i.nome, tamanho: i.tamanho, situacao: i.situacao, detalhe: i.detalhe, ms: i.ms, cliente: i.cliente || "", dados: i.dados ? { codigo: i.dados.codigo, vencimento: i.dados.vencimento, valor: i.dados.valor, nome: i.dados.nome, pix: !!i.dados.pixCopiaCola, motivo: i.dados.leituraMotivo } : null, seq: i.seq })),
  };
}

const ROTULO = { fila: "Na fila", lendo: "Lendo", lido: "Lido (não enviado)", enviando: "Enviando", enviado: "Enviado", ja_enviado: "Já enviado antes", sem_pix: "Sem Pix", erro_leitura: "Erro na leitura", erro_envio: "Erro no envio" };
function csv() {
  const celula = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const linhas = [["arquivo", "situacao", "detalhe", "codigo", "vencimento", "valor", "nome_lido", "pix", "cliente", "motivo_leitura", "segundos"].join(";")];
  for (const i of E.itens) {
    linhas.push([i.nome, ROTULO[i.situacao] || i.situacao, i.detalhe, i.dados?.codigo, i.dados?.vencimento, i.dados?.valor, i.dados?.nome, i.dados?.pixCopiaCola ? "sim" : "não", i.cliente, i.dados?.leituraMotivo, i.ms ? (i.ms / 1000).toFixed(1) : ""].map(celula).join(";"));
  }
  return "﻿" + linhas.join("\r\n");
}

// ---------- HTTP ----------
const TIPOS = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const hostsOk = new Set([`localhost:${PORTA}`, `127.0.0.1:${PORTA}`]);

const json = (res, status, corpo) => {
  const txt = JSON.stringify(corpo);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(txt);
};
const lerJson = async (req) => {
  const partes = [];
  let total = 0;
  for await (const p of req) {
    total += p.length;
    if (total > 2_000_000) throw new Error("Corpo grande demais");
    partes.push(p);
  }
  try {
    return JSON.parse(Buffer.concat(partes).toString("utf8") || "{}");
  } catch {
    return {};
  }
};

const servidor = createServer(async (req, res) => {
  try {
    // Só aceita o próprio navegador local falando com esta página (barra outros sites e DNS rebinding).
    if (!hostsOk.has(String(req.headers.host))) return json(res, 403, { error: "Host não permitido" });
    const origem = req.headers.origin;
    if (origem && !hostsOk.has(new URL(origem).host)) return json(res, 403, { error: "Origem não permitida" });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const rota = `${req.method} ${url.pathname}`;
    if (req.method !== "GET" && req.headers["x-extrator"] !== "1") return json(res, 403, { error: "Requisição inválida" });

    switch (rota) {
      case "GET /api/config":
        return json(res, 200, { api: config.api, supabase: config.supabase, anon: config.anon ? "•".repeat(8) : "", anonPreenchida: !!config.anon, email: config.email, conectado: site.conectado(), nucleos, memGb: Math.round(memGb), sugestaoThreads, enviadosAntes: Object.keys(enviados).length });
      case "POST /api/config": {
        const b = await lerJson(req);
        config = { ...config, api: b.api ?? config.api, supabase: b.supabase ?? config.supabase, ...(b.anon && !/^•+$/.test(b.anon) ? { anon: b.anon } : {}) };
        salvarConfig();
        site.configurar(config);
        return json(res, 200, { ok: true });
      }
      case "POST /api/login": {
        const b = await lerJson(req);
        site.configurar(config);
        const r = await site.entrar(String(b.email || "").trim(), String(b.senha || ""));
        config.email = r.email;
        salvarConfig();
        return json(res, 200, { ok: true, email: r.email });
      }
      case "POST /api/logout":
        site.sair();
        E.clientes = null;
        return json(res, 200, { ok: true });
      case "POST /api/fonte": {
        const b = await lerJson(req);
        return json(res, 200, await adicionarFonte(b.upload ? "__upload__" : b.caminho));
      }
      case "POST /api/limpar-lista": {
        limparLista();
        return json(res, 200, { ok: true });
      }
      case "PUT /api/upload": {
        if (E.fase === "rodando" || E.fase === "pausado") return json(res, 409, { error: "Extração em andamento" });
        const nome = basename(String(url.searchParams.get("nome") || "arquivo.pdf")).replace(/[\\/:*?"<>|]+/g, "_");
        const n = `${Date.now()}${String(url.searchParams.get("n") || "").replace(/\D/g, "")}`;
        const partes = [];
        for await (const p of req) partes.push(p);
        writeFileSync(join(ENTRADA, `up${n}__${nome}`), Buffer.concat(partes));
        return json(res, 200, { ok: true });
      }
      case "POST /api/iniciar":
        await iniciar(await lerJson(req));
        return json(res, 200, { ok: true });
      case "POST /api/pausar":
        pausar();
        return json(res, 200, { ok: true });
      case "POST /api/continuar":
        continuar();
        return json(res, 200, { ok: true });
      case "POST /api/parar":
        pararTudo();
        return json(res, 200, { ok: true });
      case "POST /api/enviar-lidos":
        await enviarLidos(await lerJson(req));
        return json(res, 200, { ok: true });
      case "POST /api/reler":
        reler();
        return json(res, 200, { ok: true });
      case "GET /api/estado":
        return json(res, 200, visao(Number(url.searchParams.get("desde")) || 0));
      case "GET /api/relatorio.csv":
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="extracao-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv"` });
        return res.end(csv());
    }

    if (req.method === "GET") {
      const arq = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const caminho = resolve(aqui, "public", arq);
      if (caminho.startsWith(join(aqui, "public")) && existsSync(caminho) && statSync(caminho).isFile()) {
        res.writeHead(200, { "Content-Type": TIPOS[extname(caminho)] || "application/octet-stream", "Cache-Control": "no-store" });
        return res.end(readFileSync(caminho));
      }
    }
    json(res, 404, { error: "Não encontrado" });
  } catch (err) {
    json(res, 400, { error: String(err?.message || err) });
  }
});

servidor.listen(PORTA, "127.0.0.1", () => {
  console.log(`\nExtrator local pronto: http://localhost:${PORTA}`);
  console.log(`${nucleos} threads de CPU, ${Math.round(memGb)} GB de RAM -> sugestão: ${sugestaoThreads} PDFs lidos ao mesmo tempo.\n`);
  if (process.env.EXTRATOR_ABRIR !== "0") {
    import("node:child_process").then(({ exec }) => {
      const cmd = process.platform === "win32" ? `start "" http://localhost:${PORTA}` : process.platform === "darwin" ? `open http://localhost:${PORTA}` : `xdg-open http://localhost:${PORTA}`;
      exec(cmd, () => {});
    });
  }
});
servidor.on("error", (e) => {
  console.error(e.code === "EADDRINUSE" ? `A porta ${PORTA} já está em uso (o extrator já está aberto?). Use EXTRATOR_PORTA=4011 para outra.` : e.message);
  process.exit(1);
});

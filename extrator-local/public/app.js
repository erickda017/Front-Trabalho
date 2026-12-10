"use strict";
const $ = (id) => document.getElementById(id);
const ROTULO = { fila: "Na fila", lendo: "Lendo…", lido: "Lido (não enviado)", enviando: "Enviando…", enviado: "Enviado", ja_enviado: "Já enviado antes", sem_pix: "Sem Pix", erro_leitura: "Erro na leitura", erro_envio: "Erro no envio" };
const linhas = new Map(); // id -> item
let desde = 0;
let filtro = "todos";
let fonteCarregada = false;
let conectado = false;
let ultimaFase = "ocioso";

async function api(caminho, corpo, metodo) {
  const m = metodo || (corpo === undefined ? "GET" : "POST");
  const res = await fetch(caminho, { method: m, headers: { "X-Extrator": "1", ...(corpo !== undefined && !(corpo instanceof Blob) ? { "Content-Type": "application/json" } : {}) }, body: corpo === undefined ? undefined : corpo instanceof Blob ? corpo : JSON.stringify(corpo) });
  const dados = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(dados.error || `Erro ${res.status}`);
  return dados;
}
const mostrarErro = (msg) => { $("erro").textContent = msg || ""; $("erro").classList.toggle("oculto", !msg); };
const tempo = (s) => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${m}min` : m ? `${m}min ${s % 60}s` : `${s}s`; };
const mb = (b) => (b / 1048576).toFixed(0) + " MB";

// ---------- conexão ----------
async function carregarConfig() {
  const c = await api("/api/config");
  $("api").value = c.api; $("supabase").value = c.supabase; $("anon").value = c.anon; $("email").value = c.email || "";
  $("threads").value = $("threads").value || c.sugestaoThreads;
  $("dicaThreads").textContent = `(seu PC: ${c.nucleos} threads, ${c.memGb} GB — sugerido ${c.sugestaoThreads})`;
  marcarConexao(c.conectado);
  if (!c.api || !c.supabase || !c.anonPreenchida) document.querySelector("#cxForm details").open = true;
}
function marcarConexao(c) {
  conectado = !!c;
  $("cxForm").classList.toggle("oculto", conectado);
  $("cxOk").classList.toggle("oculto", !conectado);
  if (c) $("cxQuem").textContent = `Conectado como ${c.email}`;
  $("cxEstado").textContent = conectado ? "" : "(necessário para enviar)";
  atualizarBotoes();
}
$("entrar").onclick = async () => {
  $("cxMsg").textContent = "Entrando…"; $("cxMsg").className = "mut";
  try {
    await api("/api/config", { api: $("api").value, supabase: $("supabase").value, anon: $("anon").value });
    const r = await api("/api/login", { email: $("email").value, senha: $("senha").value });
    $("senha").value = ""; $("cxMsg").textContent = "";
    marcarConexao({ email: r.email });
  } catch (e) { $("cxMsg").textContent = e.message; $("cxMsg").className = "err"; }
};
$("senha").addEventListener("keydown", (e) => e.key === "Enter" && $("entrar").click());
$("sair").onclick = async () => { await api("/api/logout", {}); marcarConexao(null); };

// ---------- escolher os PDFs (a lista ACUMULA: dá para adicionar de várias pastas e só então clicar em Iniciar) ----------
const resumo = (r) => `${r.adicionados ?? r.total} adicionado(s)${r.repetidos ? ` (${r.repetidos} repetido(s) ignorado(s))` : ""}. Na lista: ${r.total} PDF(s), ${mb(r.bytes)}${r.jaEnviados ? ` — ${r.jaEnviados} já foram enviados numa execução anterior` : ""}. Adicione mais ou clique em Iniciar.`;
async function aoCarregarFonte(promessa) {
  $("fonteMsg").className = "mut"; $("fonteMsg").textContent = "Adicionando…";
  try { const r = await promessa; fonteCarregada = true; $("fonteMsg").textContent = resumo(r); $("fonteMsg").className = "ok"; mostrarErro(""); $("fim").classList.add("oculto"); $("caminho").value = ""; await atualizar(); }
  catch (e) { $("fonteMsg").textContent = e.message; $("fonteMsg").className = "err"; }
  atualizarBotoes();
}
$("limpar").onclick = async () => {
  if (!confirm("Tirar todos os PDFs da lista? (o que já foi enviado ao site continua lá)")) return;
  try { await api("/api/limpar-lista", {}); linhas.clear(); desde = 0; fonteCarregada = false; ultimaFase = "ocioso"; $("fonteMsg").textContent = "Lista vazia."; $("fonteMsg").className = "mut"; $("fim").classList.add("oculto"); mostrarErro(""); await atualizar(); }
  catch (e) { mostrarErro(e.message); }
};
$("buscar").onclick = () => aoCarregarFonte(api("/api/fonte", { caminho: $("caminho").value }));
$("caminho").addEventListener("keydown", (e) => e.key === "Enter" && $("buscar").click());
$("pickPasta").onclick = () => $("filePasta").click();
$("pickArqs").onclick = () => $("fileArqs").click();
async function enviarArquivos(files) {
  const lista = [...files].filter((f) => /\.(pdf|zip)$/i.test(f.name));
  if (!lista.length) { $("fonteMsg").textContent = "Nenhum PDF nesses arquivos."; $("fonteMsg").className = "err"; return; }
  await aoCarregarFonte((async () => {
    for (let i = 0; i < lista.length; i++) {
      $("fonteMsg").textContent = `Copiando ${i + 1}/${lista.length}…`;
      await api(`/api/upload?nome=${encodeURIComponent(lista[i].name)}&n=${i}`, lista[i], "PUT");
    }
    return api("/api/fonte", { upload: true });
  })());
}
$("filePasta").onchange = (e) => enviarArquivos(e.target.files);
$("fileArqs").onchange = (e) => enviarArquivos(e.target.files);
async function arquivosDoDrop(items) {
  const saida = [];
  const ler = (entrada) => new Promise((ok) => {
    if (entrada.isFile) return entrada.file((f) => { saida.push(f); ok(); }, ok);
    const leitor = entrada.createReader(); const todos = [];
    const lote = () => leitor.readEntries(async (es) => { if (!es.length) { await Promise.all(todos.map(ler)); return ok(); } todos.push(...es); lote(); }, ok);
    lote();
  });
  await Promise.all([...items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean).map(ler));
  return saida;
}
const drop = $("drop");
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("sobre"); };
drop.ondragleave = () => drop.classList.remove("sobre");
drop.ondrop = async (e) => { e.preventDefault(); drop.classList.remove("sobre"); enviarArquivos(await arquivosDoDrop(e.dataTransfer.items)); };

// ---------- controles ----------
function opcoes() { return { threads: Number($("threads").value) || undefined, pularEnviados: $("pular").checked, anexarPdf: $("anexar").checked, soExtrair: $("soExtrair").checked }; }
async function acao(caminho, corpo) { mostrarErro(""); try { await api(caminho, corpo ?? {}); } catch (e) { mostrarErro(e.message); } atualizar(); }
$("iniciar").onclick = () => { $("fim").classList.add("oculto"); acao("/api/iniciar", opcoes()); };
$("pausar").onclick = () => acao("/api/pausar");
$("continuar").onclick = () => acao("/api/continuar");
$("parar").onclick = () => acao("/api/parar");
$("enviarLidos").onclick = () => acao("/api/enviar-lidos", { anexarPdf: $("anexar").checked });
$("reler").onclick = () => acao("/api/reler").then(() => acao("/api/iniciar", opcoes()));

let ultimoEstado = null;
function atualizarBotoes() {
  const f = ultimoEstado?.fase || "ocioso"; const c = ultimoEstado?.contadores || {};
  const rodando = f === "rodando", pausado = f === "pausado";
  const naFila = c.fila || 0;
  $("iniciar").textContent = naFila ? `Iniciar (${naFila} na fila)` : "Iniciar";
  $("limpar").classList.toggle("oculto", rodando || pausado || !(ultimoEstado?.total));
  $("iniciar").disabled = rodando || pausado || !(naFila || c.ja_enviado);
  $("pausar").classList.toggle("oculto", !rodando);
  $("continuar").classList.toggle("oculto", !pausado);
  $("parar").classList.toggle("oculto", !(rodando || pausado));
  const pendEnvio = (c.lido || 0) + (c.erro_envio || 0);
  $("enviarLidos").classList.toggle("oculto", rodando || pausado || !pendEnvio || !conectado);
  $("reler").classList.toggle("oculto", rodando || pausado || !c.erro_leitura);
  $("csv").classList.toggle("oculto", !(ultimoEstado?.total));
  for (const id of ["threads", "pular", "anexar", "soExtrair"]) $(id).disabled = rodando || pausado;
}

// ---------- andamento ----------
function renderNums(e) {
  const c = e.contadores;
  const caixas = [
    ["Lidos", e.prontos - (c.ja_enviado || 0), ""], ["Enviados", c.enviado || 0, "ok"], ["Com Pix", e.comPix, ""], ["Com Código (OS)", e.comCodigo, ""], ["Com vencimento", e.comVenc, ""],
    ["Sem Pix", c.sem_pix || 0, c.sem_pix ? "warn" : ""], ["Erros", (c.erro_leitura || 0) + (c.erro_envio || 0), (c.erro_leitura || c.erro_envio) ? "err" : ""], ["Já enviados antes", c.ja_enviado || 0, ""],
  ];
  $("nums").innerHTML = caixas.map(([t, v, cls]) => `<div class="num"><b class="${cls}">${v}</b><span>${t}</span></div>`).join("");
}
function renderFiltros(e) {
  const c = e.contadores;
  const opcoesF = [["todos", `Todos (${e.total})`], ...Object.keys(ROTULO).filter((k) => c[k]).map((k) => [k, `${ROTULO[k]} (${c[k]})`]), ["atencao", "Falta Código/vencimento"]];
  $("filtros").innerHTML = opcoesF.map(([k, t]) => `<button data-f="${k}" class="${filtro === k ? "on" : ""}">${t}</button>`).join("");
  for (const b of $("filtros").children) b.onclick = () => { filtro = b.dataset.f; renderTabela(); renderFiltros(ultimoEstado); };
}
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function passa(i) { return filtro === "todos" || (filtro === "atencao" ? i.dados && (!i.dados.codigo || !i.dados.vencimento) : i.situacao === filtro); }
function renderTabela() {
  const itens = [...linhas.values()].filter(passa).slice(0, 1500);
  $("corpo").innerHTML = itens.map((i) => {
    const d = i.dados;
    return `<tr><td class="nome" title="${esc(i.nome)}">${esc(i.nome)}</td><td><span class="tag ${i.situacao}">${ROTULO[i.situacao] || i.situacao}</span></td>` +
      `<td>${d ? esc(d.codigo) || '<span class="warn">não lido</span>' : ""}</td><td>${d ? esc(d.vencimento) || '<span class="warn">não lido</span>' : ""}</td><td>${d ? esc(d.valor) || "—" : ""}</td>` +
      `<td class="nome">${d ? esc(d.nome) || "—" : ""}</td><td>${d ? (d.pix ? '<span class="ok">sim</span>' : '<span class="warn">não</span>') : ""}</td><td class="det">${esc(i.detalhe)}${i.ms ? ` <span class="mut">(${(i.ms / 1000).toFixed(1)}s)</span>` : ""}</td></tr>`;
  }).join("");
}
async function atualizar() {
  try {
    const e = await api(`/api/estado?desde=${desde}`);
    ultimoEstado = e; desde = e.seq;
    for (const i of e.itens) linhas.set(i.id, i);
    if (e.total && !fonteCarregada) { fonteCarregada = true; }
    const pct = e.total ? Math.round((e.prontos / e.total) * 100) : 0;
    $("barra").style.width = pct + "%";
    const extra = e.fase === "rodando" ? ` · ${Math.round(e.porMin)} PDFs/min${e.restanteSeg ? ` · faltam ~${tempo(e.restanteSeg)}` : ""}` : e.fase === "pausado" ? " · pausado" : e.decorrido ? ` · levou ${tempo(e.decorrido)}` : "";
    $("progTxt").textContent = e.total ? `${e.prontos} / ${e.total} (${pct}%)${extra}` : "";
    renderNums(e); renderFiltros(e); renderTabela(); atualizarBotoes();
    if (e.fase === "concluido" && ultimaFase !== "concluido") {
      const c = e.contadores; const problemas = (c.erro_leitura || 0) + (c.erro_envio || 0) + (c.sem_pix || 0);
      $("fim").classList.remove("oculto");
      $("fim").innerHTML = ($("soExtrair").checked ? `Extração concluída (nada foi enviado ao site). ` : `Concluído: <b>${c.enviado || 0}</b> enviado(s) ao site. `) + (problemas ? `<span class="warn">${problemas} precisam de atenção (veja a tabela / baixe o relatório).</span> ` : "") + `Agora clique em <b>Atualizar Pix</b> na planilha.`;
    }
    ultimaFase = e.fase;
  } catch (err) { /* servidor local fora do ar */ }
}
carregarConfig().then(atualizar);
setInterval(atualizar, 900);

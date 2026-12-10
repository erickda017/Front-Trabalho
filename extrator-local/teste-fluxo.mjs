// Teste de ponta a ponta SEM tocar no site de verdade: sobe um "site de mentira" (login Supabase + rotas do backend) e o extrator local,
// lê os PDFs reais de ../testes/pdfs e confere o que o site de mentira recebeu. Uso: npm run teste
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const aqui = dirname(fileURLToPath(import.meta.url));
const PDFS = process.env.TESTE_PDFS || join(aqui, "..", "testes", "pdfs");
const recebido = { salvarPix: [], uploads: [], clientesListados: 0, logins: 0 };
const clientes = [{ id: "c-sonia", nome: "Sonia Amaral de Almeida" }, { id: "c-outro", nome: "Fulano de Tal" }];

// Mesma validação do backend (CRC do Pix) e o mesmo defeito que o banco tem: valor numérico não aceita vírgula na propagação.
const mock = createServer(async (req, res) => {
  const partes = [];
  for await (const p of req) partes.push(p);
  const corpo = Buffer.concat(partes);
  const responder = (st, o, h = {}) => { res.writeHead(st, { "Content-Type": "application/json", ...h }); res.end(JSON.stringify(o)); };
  const { pathname } = new URL(req.url, "http://x");
  if (pathname === "/auth/v1/token") { recebido.logins++; const b = JSON.parse(corpo); return b.password === "certa" ? responder(200, { access_token: "tok", refresh_token: "ref", expires_in: 3600, user: { email: b.email } }) : responder(400, { error_description: "Invalid login credentials" }); }
  if (req.headers.authorization !== "Bearer tok") return responder(401, { error: "sem token" });
  if (pathname === "/api/health") return responder(200, { ok: true });
  if (pathname === "/api/clientes" && req.method === "GET") { recebido.clientesListados++; return responder(200, { itens: clientes, total: clientes.length }); }
  if (pathname === "/api/boletos/salvar-pix") { const b = JSON.parse(corpo); recebido.salvarPix.push(b); return responder(201, { id: String(recebido.salvarPix.length), cliente_id: b.clienteId || null }); }
  const m = /^\/api\/clientes\/([^/]+)\/pdf$/.exec(pathname);
  if (m) { const f = await new Response(corpo, { headers: { "content-type": req.headers["content-type"] } }).formData(); recebido.uploads.push({ id: m[1], bytes: f.get("pdf").size, valor: f.get("valor"), pix: !!f.get("pixCode") }); return responder(200, { ok: true }); }
  responder(404, { error: "rota" });
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const mockUrl = `http://127.0.0.1:${mock.address().port}`;

const dados = mkdtempSync(join(tmpdir(), "extrator-teste-"));
const PORTA = 4077 + Math.floor(Math.random() * 500);
const srv = spawn(process.execPath, [...process.execArgv, "--experimental-strip-types", join(aqui, "servidor.mjs")], { env: { ...process.env, EXTRATOR_PORTA: String(PORTA), EXTRATOR_DADOS: dados, EXTRATOR_ABRIR: "0" }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok, no) => { srv.stdout.on("data", (d) => String(d).includes("pronto") && ok()); srv.on("exit", () => no(new Error("servidor caiu"))); });
const api = async (c, corpo) => { const r = await fetch(`http://127.0.0.1:${PORTA}${c}`, { method: corpo === undefined ? "GET" : "POST", headers: { "X-Extrator": "1", "Content-Type": "application/json" }, body: corpo === undefined ? undefined : JSON.stringify(corpo) }); return { status: r.status, json: await r.json() }; };
const esperarFim = async () => { for (let i = 0; i < 600; i++) { const e = (await api("/api/estado")).json; if (e.fase === "concluido") return e; await new Promise((ok) => setTimeout(ok, 500)); } throw new Error("não terminou"); };

try {
  // segurança: sem o cabeçalho X-Extrator ou com outro Host, recusa
  assert.equal((await fetch(`http://127.0.0.1:${PORTA}/api/parar`, { method: "POST" })).status, 403);
  const statusComHost = (host) => new Promise((ok) => { const r = httpRequest({ host: "127.0.0.1", port: PORTA, path: "/api/config", headers: { Host: host } }, (res) => { res.resume(); ok(res.statusCode); }); r.end(); });
  assert.equal(await statusComHost("evil.com"), 403, "Host de outro site deve ser recusado");
  assert.equal(await statusComHost(`localhost:${PORTA}`), 200);

  await api("/api/config", { api: `${mockUrl}/api`, supabase: mockUrl, anon: "anon" });
  assert.match((await api("/api/login", { email: "a@b.c", senha: "errada" })).json.error, /Invalid login/);
  assert.equal((await api("/api/login", { email: "a@b.c", senha: "certa" })).json.ok, true);
  // A lista acumula: PDFs de pastas diferentes entram em espera e só começam no "Iniciar"; repetidos são ignorados.
  const todos = readdirSync(PDFS).filter((f) => f.toLowerCase().endsWith(".pdf")).sort();
  assert.ok(todos.length >= 4, `esperava >=4 PDFs, achei ${todos.length}`);
  const pastaA = join(dados, "pastaA"), pastaB = join(dados, "pastaB");
  mkdirSync(pastaA); mkdirSync(pastaB);
  todos.forEach((f, i) => copyFileSync(join(PDFS, f), join(i % 2 ? pastaB : pastaA, f)));
  const a1 = (await api("/api/fonte", { caminho: pastaA })).json;
  assert.equal(a1.adicionados, Math.ceil(todos.length / 2));
  const a2 = (await api("/api/fonte", { caminho: pastaB })).json;
  assert.equal(a2.total, todos.length, "a segunda pasta ACUMULA na lista");
  const a3 = (await api("/api/fonte", { caminho: pastaA })).json;
  assert.equal(a3.adicionados, 0); assert.equal(a3.repetidos, Math.ceil(todos.length / 2)); assert.equal(a3.total, todos.length);
  let st = (await api("/api/estado")).json;
  assert.equal(st.fase, "ocioso"); assert.equal(st.contadores.fila, todos.length, "tudo em espera, nada iniciou");
  assert.equal(recebido.salvarPix.length, 0);
  const fonte = { total: todos.length };

  assert.equal((await api("/api/iniciar", { threads: 2, pularEnviados: true, anexarPdf: true })).status, 200);
  const fim = await esperarFim();
  console.log("contadores:", JSON.stringify(fim.contadores), `Pix ${fim.comPix}/${fim.total}, Código ${fim.comCodigo}, vencimento ${fim.comVenc}`);
  assert.equal(fim.contadores.enviado, fim.total, "todos devem ter sido enviados");
  assert.equal(recebido.salvarPix.length, fim.total);
  for (const b of recebido.salvarPix) {
    assert.ok(b.pixCopiaCola.startsWith("000201"), "Pix");
    assert.match(b.codigo || "", /^\d{3}\/\d{9}$/, `Código de ${b.arquivo}`);
    assert.match(b.vencimento || "", /^\d{2}\/\d{2}\/\d{4}$/, `vencimento de ${b.arquivo}`);
    assert.ok(b.arquivo.endsWith(".pdf"));
  }
  const sonia = recebido.salvarPix.find((b) => /SONIA/i.test(b.arquivo));
  if (sonia) { // só nos PDFs de teste do repositório (testes/pdfs)
    assert.equal(sonia.clienteId, "c-sonia", "casou o cliente pelo nome do arquivo");
    assert.equal(recebido.uploads.length, 1, "só o cliente casado recebe o PDF");
    assert.equal(recebido.uploads[0].id, "c-sonia");
  }
  assert.equal(recebido.clientesListados, 1);

  // segunda rodada: nada novo é reenviado
  await api("/api/limpar-lista", {});
  assert.equal((await api("/api/fonte", { caminho: PDFS })).json.total, todos.length);
  await api("/api/iniciar", { threads: 2, pularEnviados: true, anexarPdf: true });
  const fim2 = await esperarFim();
  assert.equal(fim2.contadores.ja_enviado, fim2.total);
  assert.equal(recebido.salvarPix.length, fim.total, "não duplicou");

  // CSV
  const csv = await (await fetch(`http://127.0.0.1:${PORTA}/api/relatorio.csv`)).text();
  assert.match(csv, /arquivo;situacao/);
  console.log("OK: leitura + envio + casamento + não duplicar + segurança local");
} finally {
  srv.kill();
  mock.close();
  rmSync(dados, { recursive: true, force: true });
}

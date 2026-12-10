// Fala com o site (backend Render + Supabase Auth) exatamente como o navegador faz: mesmo login, mesmas rotas, mesmo corpo.
//   Login:    POST {SUPABASE_URL}/auth/v1/token?grant_type=password   (chave "anon", pública por design -- a mesma do site)
//   Extração: POST {API}/boletos/salvar-pix                            (o que a tela /pix chama depois de ler o PDF)
//   PDF:      POST {API}/clientes/:id/pdf                              (guarda o PDF no cliente casado pelo nome do arquivo)
//   Clientes: GET  {API}/clientes?page&per_page                        (para casar o arquivo com o cliente, como o site)
// O backend limita ~600 requisições / 5 min por usuário (lib/rateLimit.js): aqui as chamadas saem num ritmo seguro (fila única) e,
// se vier 429, espera e tenta de novo -- nunca perde um PDF por isso.

const ESPERA_ENTRE_CHAMADAS_MS = 650; // ~1,5 req/s => ~460 por 5 min, abaixo do teto de 600
const TENTATIVAS = 5;

const dormir = (ms) => new Promise((ok) => setTimeout(ok, ms));
const semBarraFinal = (u) => String(u || "").trim().replace(/\/+$/, "");

export function criarSite() {
  const cfg = { api: "", supabase: "", anon: "" };
  let sessao = null; // { access, refresh, expira (ms), email }
  let fila = Promise.resolve();
  let ultimaChamada = 0;
  let pausaAte = 0;

  const configurar = ({ api, supabase, anon }) => {
    cfg.api = semBarraFinal(api);
    cfg.supabase = semBarraFinal(supabase);
    cfg.anon = String(anon || "").trim();
  };

  async function pedirToken(corpoQuery, corpo) {
    const res = await fetch(`${cfg.supabase}/auth/v1/token?grant_type=${corpoQuery}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: cfg.anon },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error_description || json.msg || json.error || `Login recusado (${res.status})`);
    return json;
  }

  const guardar = (json, email) => {
    sessao = { access: json.access_token, refresh: json.refresh_token, expira: Date.now() + (Number(json.expires_in) || 3600) * 1000, email: email || sessao?.email || json.user?.email || "" };
  };

  async function entrar(email, senha) {
    if (!cfg.api || !cfg.supabase || !cfg.anon) throw new Error("Preencha o endereço da API, o do Supabase e a chave anon.");
    guardar(await pedirToken("password", { email, password: senha }), email);
    return { email: sessao.email };
  }

  async function token() {
    if (!sessao) throw new Error("Entre com seu e-mail e senha do site primeiro.");
    if (Date.now() > sessao.expira - 90_000) guardar(await pedirToken("refresh_token", { refresh_token: sessao.refresh }));
    return sessao.access;
  }

  // Uma chamada de cada vez, com ritmo fixo e pausa global quando o servidor pede (429) ou está acordando (Render free).
  function chamar(caminho, opcoes = {}) {
    const rodar = async () => {
      let ultimoErro = null;
      for (let t = 1; t <= TENTATIVAS; t++) {
        const espera = Math.max(0, ultimaChamada + ESPERA_ENTRE_CHAMADAS_MS - Date.now(), pausaAte - Date.now());
        if (espera) await dormir(espera);
        ultimaChamada = Date.now();
        try {
          const headers = { Authorization: `Bearer ${await token()}`, ...(opcoes.json ? { "Content-Type": "application/json" } : {}) };
          const res = await fetch(`${cfg.api}${caminho}`, {
            method: opcoes.metodo || "GET",
            headers,
            body: opcoes.json ? JSON.stringify(opcoes.json) : opcoes.form,
            signal: AbortSignal.timeout(opcoes.timeoutMs || 120_000),
          });
          const dados = await res.json().catch(() => ({}));
          if (res.ok) return dados;
          if (res.status === 429) {
            const seg = Number(res.headers.get("retry-after")) || 60;
            pausaAte = Date.now() + Math.min(seg, 300) * 1000;
            ultimoErro = new Error("O site pediu para ir mais devagar (limite de requisições); aguardando.");
            continue;
          }
          if (res.status === 401 && sessao) {
            sessao.expira = 0; // força renovar o token na próxima
            ultimoErro = new Error("Sessão expirou; renovando.");
            continue;
          }
          if (res.status >= 500 || res.status === 408) {
            ultimoErro = new Error(dados.error || `Servidor indisponível (${res.status})`);
            await dormir(2000 * t);
            continue;
          }
          const erro = new Error(dados.error || `Erro ${res.status}`);
          erro.definitivo = true; // 4xx de validação: repetir não adianta
          throw erro;
        } catch (err) {
          if (err.definitivo) throw err;
          ultimoErro = err;
          await dormir(1500 * t);
        }
      }
      throw ultimoErro || new Error("Falha ao falar com o site.");
    };
    const proxima = fila.then(rodar, rodar);
    fila = proxima.then(() => undefined, () => undefined);
    return proxima;
  }

  async function listarClientes() {
    const todos = [];
    for (let pagina = 1; ; pagina++) {
      const { itens = [], total = 0 } = await chamar(`/clientes?page=${pagina}&per_page=5000`);
      todos.push(...itens.map((c) => ({ id: c.id, nome: c.nome })));
      if (todos.length >= total || itens.length === 0) break;
    }
    return todos;
  }

  const salvarPix = (dados) => chamar("/boletos/salvar-pix", { metodo: "POST", json: dados });

  function anexarPdf(clienteId, bytes, nomeArquivo, dados) {
    const form = new FormData();
    form.append("pdf", new Blob([bytes], { type: "application/pdf" }), nomeArquivo);
    if (dados.pixCopiaCola) form.append("pixCode", dados.pixCopiaCola);
    if (dados.valor) form.append("valor", dados.valor);
    if (dados.vencimento) form.append("vencimento", dados.vencimento);
    if (dados.linhaDigitavel) form.append("linhaDigitavel", dados.linhaDigitavel);
    return chamar(`/clientes/${clienteId}/pdf`, { metodo: "POST", form, timeoutMs: 300_000 });
  }

  return {
    configurar,
    entrar,
    sair: () => {
      sessao = null;
    },
    conectado: () => (sessao ? { email: sessao.email } : null),
    listarClientes,
    salvarPix,
    anexarPdf,
    saude: () => chamar("/health").catch(() => null),
  };
}

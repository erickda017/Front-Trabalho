// Monta a versão PORTÁTIL para Windows: uma pasta/zip com o Node.js dentro (node.exe), as dependências já instaladas e o INICIAR.bat.
// No PC de destino não é preciso instalar nada nem ter permissão de administrador: descompactar e dar dois cliques.
//
//   node --experimental-strip-types empacotar.mjs [--com-env] [--plataforma=win32-x64|linux-x64] [--sem-zip]
//
// --com-env      copia VITE_API_URL / VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY de ../.env (endereços e chave "anon", públicos por design;
//                NUNCA copia senha nem chave service_role) para o pacote já abrir configurado.
// --plataforma   win32-x64 (padrão) ou linux-x64 (só para testar o pacote aqui, usando o node da própria máquina).
// Saída: dist/Extrator-Local-<plataforma>/ e dist/Extrator-Local-<plataforma>.zip
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const aqui = dirname(fileURLToPath(import.meta.url));
const raizFront = join(aqui, "..");
const args = process.argv.slice(2);
const plataforma = args.find((a) => a.startsWith("--plataforma="))?.slice(13) ?? "win32-x64";
const [os, cpu] = plataforma.split("-");
const comEnv = args.includes("--com-env");
const semZip = args.includes("--sem-zip");
const nome = `Extrator-Local-${plataforma}`;
const dist = join(aqui, "dist");
const pasta = join(dist, nome);
const dentro = join(pasta, "extrator-local");

rmSync(pasta, { recursive: true, force: true });
mkdirSync(dentro, { recursive: true });
mkdirSync(join(pasta, "src", "lib"), { recursive: true });

// 1) código do extrator + os módulos do site que ele reaproveita (a leitura é a MESMA do navegador)
for (const f of ["servidor.mjs", "package.json", "package-lock.json", "README.md"]) cpSync(join(aqui, f), join(dentro, f));
for (const d of ["lib", "public"]) cpSync(join(aqui, d), join(dentro, d), { recursive: true });
for (const f of ["camposBoleto.ts", "ocrLocal.ts", "textoCabecalhoPdf.ts", "clienteMatch.ts"]) cpSync(join(raizFront, "src", "lib", f), join(pasta, "src", "lib", f));
// camposBoleto.ts / ocrLocal.ts importam outros módulos de src/lib: copia os que forem citados (sem sair dessa pasta)
for (let mudou = true; mudou; ) {
  mudou = false;
  for (const f of readdirSync(join(pasta, "src", "lib"))) {
    for (const m of readFileSync(join(pasta, "src", "lib", f), "utf8").matchAll(/from\s+"\.\/([\w.-]+\.ts)"/g)) {
      const alvo = join(pasta, "src", "lib", m[1]);
      if (!existsSync(alvo)) {
        cpSync(join(raizFront, "src", "lib", m[1]), alvo);
        mudou = true;
      }
    }
  }
}

// 2) dependências JÁ instaladas para a plataforma de destino (npm escolhe o binário certo do @napi-rs/canvas)
console.log(`Instalando dependências para ${plataforma}…`);
execFileSync("npm", ["ci", "--omit=dev", `--os=${os}`, `--cpu=${cpu}`, "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dentro, stdio: "inherit", shell: process.platform === "win32" });

// 3) enxuga o que o Node não usa (o pacote cai de ~300MB para ~150MB)
const nm = join(dentro, "node_modules");
const apagar = (p) => rmSync(p, { recursive: true, force: true });
for (const f of readdirSync(join(nm, "tesseract.js-core"))) if (/^tesseract-core/.test(f) && !/lstm/.test(f)) apagar(join(nm, "tesseract.js-core", f)); // só o motor LSTM é usado
for (const d of readdirSync(join(nm, "@tesseract.js-data", "por"), { withFileTypes: true })) if (d.isDirectory() && d.name !== "4.0.0_best_int") apagar(join(nm, "@tesseract.js-data", "por", d.name));
for (const d of ["build", "web", "types", "image_decoders"]) apagar(join(nm, "pdfjs-dist", d)); // só o build "legacy" é usado
for (const d of ["web", "image_decoders", "types"]) apagar(join(nm, "pdfjs-dist", "legacy", d));

// 4) Node.js portátil (Windows): baixa o .zip oficial, confere o SHA-256 publicado e extrai só o node.exe
if (os === "win32") {
  const base = "https://nodejs.org/dist/latest-v22.x/";
  const sums = await (await fetch(base + "SHASUMS256.txt")).text();
  const linha = sums.split("\n").find((l) => l.endsWith(`-win-${cpu}.zip`));
  if (!linha) throw new Error(`Node para win-${cpu} não encontrado em ${base}`);
  const [sha, arquivo] = linha.trim().split(/\s+/);
  console.log(`Baixando ${arquivo}…`);
  const bytes = Buffer.from(await (await fetch(base + arquivo)).arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error("SHA-256 do Node não confere; abortando.");
  const zip = await JSZip.loadAsync(bytes);
  const exe = zip.file(`${arquivo.replace(/\.zip$/, "")}/node.exe`);
  mkdirSync(join(pasta, "node"), { recursive: true });
  writeFileSync(join(pasta, "node", "node.exe"), await exe.async("nodebuffer"));
  writeFileSync(join(pasta, "node", "VERSAO.txt"), `${arquivo}\nSHA-256 ${sha}\nFonte oficial: ${base}\n`);
  writeFileSync(
    join(pasta, "INICIAR.bat"),
    ["@echo off", "chcp 65001 >nul", 'cd /d "%~dp0"', "echo Abrindo o extrator... (feche esta janela para encerrar)", '"node\\node.exe" --no-warnings --experimental-strip-types extrator-local\\servidor.mjs', "pause", ""].join("\r\n"),
  );
} else {
  writeFileSync(join(pasta, "INICIAR.sh"), '#!/usr/bin/env bash\ncd "$(dirname "$0")"\nexec node --no-warnings --experimental-strip-types extrator-local/servidor.mjs\n', { mode: 0o755 });
}

// 5) configuração opcional e instruções
if (comEnv) {
  const env = Object.fromEntries(readFileSync(join(raizFront, ".env"), "utf8").split(/\r?\n/).map((l) => /^\s*(VITE_(?:API_URL|SUPABASE_URL|SUPABASE_ANON_KEY))\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
  writeFileSync(join(dentro, ".env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  console.log(`.env incluído (${Object.keys(env).join(", ")}).`);
}
writeFileSync(
  join(pasta, "LEIA-ME.txt"),
  `EXTRATOR LOCAL DE FATURAS (versão portátil, não precisa instalar nada)

1. Descompacte esta pasta num lugar onde você possa gravar (Área de Trabalho, Documentos ou um pen drive). Não rode de dentro do .zip.
2. Dê dois cliques em INICIAR.bat. Uma janela preta abre e, em seguida, o navegador em http://localhost:4010 (se não abrir, digite esse endereço).
3. Entre com o e-mail e a senha do seu site${comEnv ? " (os endereços já estão preenchidos)" : " (e preencha, uma vez, os endereços em \"Endereços do site\")"}, adicione os PDFs e clique em Iniciar.
4. Quando terminar, clique em "Atualizar Pix" na planilha. Para encerrar, feche a janela preta.

Se o Windows avisar "O Windows protegeu o computador" (SmartScreen): Mais informações > Executar assim mesmo.
Se a TI bloquear o INICIAR.bat ou o node.exe, não há como contornar daqui: peça liberação da pasta, ou use a extração pelo próprio site (mais lenta).
O node.exe é o Node.js oficial (veja node\\VERSAO.txt: arquivo, SHA-256 conferido e origem). O programa só escuta neste computador (127.0.0.1)
e só conversa com o SEU site. A senha não é salva. Nunca guarde PDFs de clientes em pasta compartilhada.
Mais detalhes: extrator-local\\README.md
`,
);

// 6) zip
if (!semZip) {
  const zipPath = join(dist, `${nome}.zip`);
  rmSync(zipPath, { force: true });
  execFileSync("zip", ["-qr", zipPath, nome], { cwd: dist, stdio: "inherit" });
  console.log(`Pronto: ${zipPath}`);
} else console.log(`Pronto: ${pasta}`);

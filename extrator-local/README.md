# Extrator local de faturas

Lê centenas de PDFs **no seu computador**, usando todos os núcleos, e manda o resultado para o seu site pelas mesmas rotas que a tela `/pix` usa
(`POST /boletos/salvar-pix` e `POST /clientes/:id/pdf`). Para o sistema é como se a extração tivesse sido feita no site: Pix, Código (OS), vencimento,
valor, nome e CPF ficam em "Pix extraídos" e a planilha casa normalmente ao clicar em **Atualizar Pix**.

A leitura é a **mesma** do navegador (`src/lib/camposBoleto.ts` + `ocrLocal.ts`: texto embutido → OCR local; Worker externo desligado) e o Pix vem do QR
com o mesmo método do site (`lib/pixQr.mjs`, CRC conferido). Só muda que aqui há N leitores em paralelo, sem limite de aba nem de RAM do Render.

## Versão portátil (PC da empresa, sem instalar nada)

`node --experimental-strip-types empacotar.mjs [--com-env]` (ou o workflow "Extrator local portátil" na aba Actions do GitHub) gera
`dist/Extrator-Local-win32-x64.zip` (~65 MB): pasta com `node.exe` oficial (SHA-256 conferido), dependências já instaladas para Windows,
`INICIAR.bat` e `LEIA-ME.txt`. No PC de destino: descompactar em pasta gravável e dar dois cliques em `INICIAR.bat`; não precisa de Node, instalador nem administrador.
`--com-env` já embute os endereços do site (só URLs e chave anon pública; nunca senha). Se a TI bloquear a execução de `.bat`/`.exe` não assinados, isso não tem como ser contornado.

## Como usar

1. Instale o [Node.js](https://nodejs.org) (LTS, versão 22.6 ou mais nova). Baixe/clone o repositório do front.
2. Dê dois cliques em `extrator-local/iniciar.bat` (Windows) ou rode `./iniciar.sh` (Mac/Linux). Na primeira vez instala as dependências.
   A tela abre em http://localhost:4010.
3. **Conectar**: e-mail e senha que você usa no site. Os endereços (API, Supabase, chave anon) vêm do `.env` do front, se existir na pasta acima;
   senão abra "Endereços do site" e cole os valores `VITE_API_URL`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (os mesmos da Vercel).
   A senha **não é salva**; só o e-mail e os endereços ficam em `dados/config.json`.
4. **Escolher os PDFs**: cole o caminho de uma pasta (ou `.zip`), ou arraste/escolha os arquivos. Eles ficam **em espera**: a lista acumula, então repita o passo com outras pastas quantas vezes quiser (repetidos são ignorados; "Limpar lista" zera).
5. **Iniciar** (só começa aqui). Acompanhe a tabela. Ao terminar, clique em **Atualizar Pix** na planilha.

## O que ele faz por PDF (igual à tela /pix)

- Casa o arquivo com um cliente pelo nome do arquivo (mesma regra do site) e, se achar, guarda o PDF nele (desmarque "Guardar o PDF…" para não subir os PDFs).
- Grava a extração (Pix, vencimento, valor, linha digitável, Código, nome, CPF, motivo da leitura).
- Sem Pix e sem cliente com esse nome = "Sem Pix" (como o site conta falha). Não perde nada: aparece na tabela e no relatório CSV.

## Detalhes úteis

- **Pode parar e continuar**: o que já foi enviado fica em `dados/enviados.json` (chave = conteúdo + nome do arquivo); "Pular o que já foi enviado antes" evita duplicar.
- **Ritmo de envio**: ~1,5 requisição/s para respeitar o limite do backend (600 por 5 min). Se o site mandar ir mais devagar (429), espera sozinho; erros de rede/servidor dormindo têm nova tentativa.
- **Só extrair**: gera a tabela/CSV sem enviar nada; depois "Enviar os que faltam" manda (precisa entrar no site).
- **Threads**: o sugerido é `núcleos − 1` (limitado pela RAM livre; cada leitor usa ~700 MB). Medido num PC de 4 núcleos: 17 PDFs em 88 s (1 leitor), 49 s (2), 31 s (3).
- **Segurança**: só escuta em 127.0.0.1, recusa outros hosts/origens, e exige o cabeçalho `X-Extrator`. Nada sai do PC além do que vai para o SEU site, com o SEU login.
- `dados/` (config, enviados, cache do OCR, PDFs copiados pelo navegador) não vai para o git. **Não commite PDFs de clientes.**

## Teste

`npm run teste` sobe um "site de mentira" local e confere leitura, envio, casamento e não-duplicação com os PDFs de `../testes/pdfs`
(`TESTE_PDFS=<pasta>` para usar outra). `node --experimental-strip-types teste-leitura.mjs <pasta> [threads]` só lê e mostra o resultado.

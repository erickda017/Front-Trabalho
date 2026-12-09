# Leitura própria do cabeçalho do boleto — Fase 1

**Problema:** PDFs subidos em /pix saíam sem Código e/ou vencimento (ex.: "Sônia": OS sem vencimento). A leitura dependia do Worker externo
`processo-de-pdf` (OCR.space grátis: limite e instabilidade) e o leitor parava ao achar o Código, sem tentar completar o vencimento.

**Decisão (aprovada):** OCR local no navegador como caminho principal; Worker externo só como reserva e desligável. Sem serviço novo em servidor.

## Arquitetura
1. `camposBoleto.ts → extrairCamposDoBoleto`: ordem **texto embutido → OCR local → Worker (reserva)**; **junção por campo** (etapa só preenche o que falta; campo lido nunca
   é sobrescrito). Worker só se faltar Código/vencimento (`VITE_WORKER_MODO=reserva`, padrão); `complemento` também completa valor/linha digitável (1 tentativa);
   `desligado` nunca chama.
2. OCR local sem CDN: `scripts/copiar-tesseract.mjs` copia worker, motor WASM (LSTM) e `por.traineddata.gz` para `public/tesseract/` no `dev`/`build`
   (gitignored); `pixWorkerClient.ts` usa `/tesseract/*` e cai no jsDelivr só se os arquivos não existirem.
3. Transparência: cada leitura devolve `fontes` (de onde veio cada campo) e `motivo` (`codigo_nao_lido`, `vencimento_nao_lido`, `codigo_e_vencimento_nao_lidos` +
   `ocr_local_indisponivel` / `worker_falhou`). Vai em `POST /boletos/salvar-pix` (`leituraMotivo`) → `pix_extracoes.leitura_motivo` (migration-37, opcional) → tela /pix.
4. `ocrLocal.lerCabecalhoPorOcr` agora **lança** se o Tesseract não carregar (antes virava "não achou Código"), para o motivo ser fiel.

## Limites conhecidos
- O OCR local não lê **valor** nem **linha digitável** (só Código, vencimento, nome): com `reserva` e OCR local resolvendo sozinho, esses dois campos ficam vazios.
  `VITE_WORKER_MODO=complemento` mantém o Worker só para eles, sem bloquear o essencial.
- OCR local é sequencial (~4 s/PDF; 95 PDFs ≈ 6–7 min). Paralelizar é Fase 2.
- Regra de casamento da planilha inalterada: OS igual e vencimento **exatamente** igual.

## Testes
`camposBoleto.check.ts` (OCR local sem Worker; caso Sônia; não sobrescreve; motivos; modos), `motivoLeitura.check.ts`, backend `pixPersistencia.test.js`;
OCR com arquivos do próprio site validado em Chromium (worker + core + modelo, 0 requisições a CDN).

## Fase 2 (não feita)
Medir com PDFs reais; desligar o Worker; 2–3 leitores OCR em paralelo; ler valor/linha digitável localmente (com consenso estrito).

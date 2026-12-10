// [2026-12] Traduz o código de motivo da leitura do PDF (ver motivoDaLeitura em camposBoleto.ts) para o operador.
// "vencimento_nao_lido;ocr_local_indisponivel:failed_to_fetch" -> "Vencimento não lido — o leitor do navegador não carregou (failed to fetch)"
// (worker_falhou só existe em registros antigos, do tempo do Worker externo, hoje aposentado)
const PARTES: Record<string, string> = {
  codigo_e_vencimento_nao_lidos: "Código e vencimento não lidos",
  codigo_nao_lido: "Código não lido",
  vencimento_nao_lido: "Vencimento não lido",
  ocr_local_indisponivel: "o leitor do navegador não carregou",
  worker_falhou: "o Worker externo falhou",
  leitura_falhou: "erro ao abrir o PDF",
};

export function descreverMotivoLeitura(motivo: string | null | undefined): string | null {
  if (!motivo) return null;
  const [principal, ...causas] = motivo.split(";").filter(Boolean);
  if (!principal) return null;
  const texto = PARTES[principal] ?? principal;
  const porque = causas.map((c) => {
    const [codigo, detalhe] = c.split(":");
    const texto = PARTES[codigo ?? c] ?? c;
    return detalhe ? `${texto} (${detalhe.replace(/_/g, " ")})` : texto;
  });
  return porque.length ? `${texto} — ${porque.join("; ")}` : texto;
}

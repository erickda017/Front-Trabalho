// [2026-12] Estado e contas do RELATÓRIO DO LOTE da tela de Pix (cada PDF enviado vira uma linha com o que foi lido e o que aconteceu),
// mais o pool de leitura CONTÍNUO. Sem React/DOM: testável em Node (loteExtracao.check.ts).

export type SituacaoLote =
  "fila" | "lendo" | "enviando" | "salvo" | "salvo_sem_cliente" | "sem_pix" | "falha";

export type ItemLote = {
  id: number;
  nome: string;
  tamanho: number;
  situacao: SituacaoLote;
  /** O que aconteceu, em português (erro, motivo da leitura, cliente casado...). */
  detalhe: string;
  codigo: string | null;
  vencimento: string | null;
  valor: string | null;
  /** Nome do titular lido no cabeçalho do PDF. */
  nomeLido: string | null;
  pix: boolean;
  /** Cliente cadastrado casado pelo nome do arquivo. */
  cliente: string | null;
  /** Código de motivo da leitura (ver motivoLeitura.ts); null = Código e vencimento lidos. */
  motivo: string | null;
  ms: number;
};

export const ROTULO_SITUACAO: Record<SituacaoLote, string> = {
  fila: "Na fila",
  lendo: "Lendo…",
  enviando: "Enviando…",
  salvo: "Salvo",
  salvo_sem_cliente: "Salvo — sem cliente",
  sem_pix: "Sem Pix",
  falha: "Falha",
};

export const novoItemLote = (id: number, nome: string, tamanho: number): ItemLote => ({
  id,
  nome,
  tamanho,
  situacao: "fila",
  detalhe: "",
  codigo: null,
  vencimento: null,
  valor: null,
  nomeLido: null,
  pix: false,
  cliente: null,
  motivo: null,
  ms: 0,
});

const emAndamento = (s: SituacaoLote) => s === "fila" || s === "lendo" || s === "enviando";

/** Lido o Pix mas faltou Código ou vencimento: a planilha NÃO vai casar este PDF. */
export const precisaAtencao = (i: ItemLote) => i.pix && (!i.codigo || !i.vencimento);

export type ContagemLote = {
  total: number;
  concluidos: number;
  salvos: number;
  semCliente: number;
  semPix: number;
  falhas: number;
  comPix: number;
  comCodigo: number;
  comVencimento: number;
  comValor: number;
  atencao: number;
};

export function contarLote(itens: ItemLote[]): ContagemLote {
  const c: ContagemLote = {
    total: itens.length,
    concluidos: 0,
    salvos: 0,
    semCliente: 0,
    semPix: 0,
    falhas: 0,
    comPix: 0,
    comCodigo: 0,
    comVencimento: 0,
    comValor: 0,
    atencao: 0,
  };
  for (const i of itens) {
    if (!emAndamento(i.situacao)) c.concluidos++;
    if (i.situacao === "salvo") c.salvos++;
    if (i.situacao === "salvo_sem_cliente") c.semCliente++;
    if (i.situacao === "sem_pix") c.semPix++;
    if (i.situacao === "falha") c.falhas++;
    if (i.pix) c.comPix++;
    if (i.codigo) c.comCodigo++;
    if (i.vencimento) c.comVencimento++;
    if (i.valor) c.comValor++;
    if (precisaAtencao(i)) c.atencao++;
  }
  return c;
}

/** Velocidade (PDFs/min) e tempo restante (s) pelo que já terminou; 0 enquanto for cedo demais para estimar. */
export function estimarRitmo(
  concluidos: number,
  total: number,
  inicio: number,
  agora: number,
): { porMin: number; restanteSeg: number } {
  const seg = (agora - inicio) / 1000;
  if (!inicio || seg < 5 || concluidos < 2) return { porMin: 0, restanteSeg: 0 };
  const porMin = (concluidos / seg) * 60;
  return { porMin, restanteSeg: Math.max(0, Math.round(((total - concluidos) / porMin) * 60)) };
}

export type FiltroLote = "todos" | SituacaoLote | "atencao" | "problemas";

export function filtrarLote(itens: ItemLote[], filtro: FiltroLote, busca = ""): ItemLote[] {
  const termo = busca.trim().toLowerCase();
  return itens.filter((i) => {
    if (filtro === "atencao" && !precisaAtencao(i)) return false;
    if (
      filtro === "problemas" &&
      i.situacao !== "falha" &&
      i.situacao !== "sem_pix" &&
      !precisaAtencao(i)
    )
      return false;
    if (
      filtro !== "todos" &&
      filtro !== "atencao" &&
      filtro !== "problemas" &&
      i.situacao !== filtro
    )
      return false;
    if (
      termo &&
      !`${i.nome} ${i.cliente ?? ""} ${i.codigo ?? ""} ${i.nomeLido ?? ""}`
        .toLowerCase()
        .includes(termo)
    )
      return false;
    return true;
  });
}

/** CSV em português para o Excel (separador ";", BOM UTF-8). */
export function loteParaCsv(
  itens: ItemLote[],
  descreverMotivo: (m: string | null) => string | null = (m) => m,
): string {
  const cel = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const linhas = [
    [
      "arquivo",
      "situacao",
      "detalhe",
      "codigo",
      "vencimento",
      "valor",
      "nome_lido",
      "pix",
      "cliente",
      "motivo_leitura",
      "segundos",
    ].join(";"),
  ];
  for (const i of itens) {
    linhas.push(
      [
        i.nome,
        ROTULO_SITUACAO[i.situacao],
        i.detalhe,
        i.codigo,
        i.vencimento,
        i.valor,
        i.nomeLido,
        i.pix ? "sim" : "não",
        i.cliente,
        descreverMotivo(i.motivo),
        i.ms ? (i.ms / 1000).toFixed(1) : "",
      ]
        .map(cel)
        .join(";"),
    );
  }
  return "﻿" + linhas.join("\r\n");
}

/**
 * Pool CONTÍNUO: mantém `concorrencia` tarefas em andamento o tempo todo, e cada uma que termina já puxa a próxima. Antes o lote andava em
 * pacotes de 10 que esperavam o mais lento terminar antes de abrir o seguinte -- com 400 PDFs, o tempo do mais lento de cada pacote era
 * desperdiçado 40 vezes. Um erro em um item nunca derruba os outros (a própria tarefa deve tratar e registrar o erro). `parar()` encerra a fila.
 */
export async function processarComPool<T>(
  itens: T[],
  concorrencia: number,
  tarefa: (item: T, indice: number) => Promise<void>,
  parar: () => boolean = () => false,
): Promise<void> {
  let proximo = 0;
  const trabalhador = async () => {
    while (!parar()) {
      const indice = proximo++;
      if (indice >= itens.length) return;
      try {
        await tarefa(itens[indice]!, indice);
      } catch {
        /* a tarefa registra o próprio erro; um item com problema não para o resto */
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(concorrencia, itens.length)) }, trabalhador),
  );
}

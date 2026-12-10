import { Download, RefreshCcw, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Aviso, Botao, Busca } from "@/components/shared/Controls";
import { SectionCard } from "@/components/shared/SectionCard";
import { StatusPill, type Tone } from "@/components/shared/StatusPill";
import {
  contarLote,
  estimarRitmo,
  filtrarLote,
  loteParaCsv,
  ROTULO_SITUACAO,
  type FiltroLote,
  type ItemLote,
  type SituacaoLote,
} from "@/lib/loteExtracao";
import { descreverMotivoLeitura } from "@/lib/motivoLeitura";
import { cn } from "@/lib/utils";

const TOM: Record<SituacaoLote, Tone> = {
  fila: "muted",
  lendo: "brand",
  enviando: "brand",
  salvo: "success",
  salvo_sem_cliente: "info",
  sem_pix: "warning",
  falha: "danger",
};
const POR_PAGINA = 200;

const tempo = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}min` : m ? `${m}min ${s % 60}s` : `${s}s`;
};

function Numero({
  rotulo,
  valor,
  tom,
  dica,
}: {
  rotulo: string;
  valor: number;
  tom?: "ok" | "aviso" | "erro" | undefined;
  dica?: string | undefined;
}) {
  return (
    <div className="border-border bg-surface-sunken rounded-md border px-3 py-2" title={dica}>
      <p
        className={cn(
          "text-lg leading-tight font-semibold tabular-nums",
          tom === "ok" && "text-success",
          tom === "aviso" && "text-warning",
          tom === "erro" && "text-destructive",
        )}
      >
        {valor}
      </p>
      <p className="text-subtle text-[11px]">{rotulo}</p>
    </div>
  );
}

/**
 * Relatório do lote: uma linha por PDF enviado, com o que foi lido (Código, vencimento, valor, nome), o que aconteceu e por quê, contadores,
 * filtros, andamento com ritmo e tempo restante, CSV e "reprocessar os que falharam". Mesmo desenho da tabela do extrator local.
 */
export function RelatorioLote({
  itens,
  inicio,
  fim,
  ativo,
  onReprocessar,
  onFechar,
}: {
  itens: ItemLote[];
  inicio: number;
  fim: number;
  ativo: boolean;
  onReprocessar: (ids: number[]) => void;
  onFechar: () => void;
}) {
  const [filtro, setFiltro] = useState<FiltroLote>("todos");
  const [busca, setBusca] = useState("");
  const [limite, setLimite] = useState(POR_PAGINA);
  const [agora, setAgora] = useState(() => Date.now());
  useEffect(() => {
    if (!ativo) return;
    const t = setInterval(() => setAgora(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ativo]);

  const c = useMemo(() => contarLote(itens), [itens]);
  const visiveis = useMemo(() => filtrarLote(itens, filtro, busca), [itens, filtro, busca]);
  const ritmo = estimarRitmo(c.concluidos, c.total, inicio, ativo ? agora : fim || agora);
  const pct = c.total ? Math.round((c.concluidos / c.total) * 100) : 0;
  const falhas = itens.filter((i) => i.situacao === "falha").map((i) => i.id);

  const filtros: Array<[FiltroLote, string, number]> = [
    ["todos", "Todos", c.total],
    ["salvo", "Salvos", c.salvos],
    ["salvo_sem_cliente", "Sem cliente", c.semCliente],
    ["sem_pix", "Sem Pix", c.semPix],
    ["falha", "Falhas", c.falhas],
    ["atencao", "Falta Código/vencimento", c.atencao],
  ];

  function baixarCsv() {
    const blob = new Blob([loteParaCsv(itens, descreverMotivoLeitura)], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `extracao-pix-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <SectionCard
      titulo="Resultado do lote"
      descricao="O que foi lido de cada PDF e o que aconteceu com ele. Fica aqui até você fechar ou enviar outro lote."
      acoes={
        <div className="flex flex-wrap items-center gap-2">
          {!ativo && falhas.length > 0 && (
            <Botao tamanho="sm" variante="outline" onClick={() => onReprocessar(falhas)}>
              <RefreshCcw className="size-3.5" />
              Tentar de novo as falhas ({falhas.length})
            </Botao>
          )}
          <Botao tamanho="sm" variante="secondary" onClick={baixarCsv} disabled={!itens.length}>
            <Download className="size-3.5" />
            Baixar CSV
          </Botao>
          {!ativo && (
            <Botao tamanho="sm" variante="ghost" onClick={onFechar} aria-label="Fechar relatório">
              <X className="size-3.5" />
            </Botao>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        <div className="space-y-1.5">
          <div className="bg-surface-sunken h-1.5 w-full overflow-hidden rounded-full">
            <div
              className="bg-primary h-full rounded-full transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="text-subtle text-xs tabular-nums">
            {c.concluidos} / {c.total} ({pct}%)
            {ativo &&
              ritmo.porMin > 0 &&
              ` · ${Math.round(ritmo.porMin)} PDFs/min${ritmo.restanteSeg ? ` · faltam ~${tempo(ritmo.restanteSeg)}` : ""}`}
            {!ativo &&
              fim > 0 &&
              inicio > 0 &&
              ` · concluído em ${tempo(Math.round((fim - inicio) / 1000))}`}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
          <Numero rotulo="Salvos" valor={c.salvos + c.semCliente} tom="ok" />
          <Numero rotulo="Com Pix" valor={c.comPix} />
          <Numero rotulo="Com Código (OS)" valor={c.comCodigo} />
          <Numero rotulo="Com vencimento" valor={c.comVencimento} />
          <Numero rotulo="Com valor" valor={c.comValor} />
          <Numero
            rotulo="Sem cliente"
            valor={c.semCliente}
            tom={c.semCliente ? "aviso" : undefined}
            dica="Pix salvo, mas nenhum cliente cadastrado com esse nome de arquivo — vincule na lista abaixo"
          />
          <Numero rotulo="Sem Pix" valor={c.semPix} tom={c.semPix ? "aviso" : undefined} />
          <Numero rotulo="Falhas" valor={c.falhas} tom={c.falhas ? "erro" : undefined} />
        </div>

        {c.atencao > 0 && (
          <Aviso tone="warning">
            {c.atencao} PDF(s) foram salvos <strong>sem Código ou sem vencimento</strong> — a
            planilha não vai casar com eles (a regra é OS e vencimento exatamente iguais). Use o
            filtro “Falta Código/vencimento” para ver quais; o motivo de cada um aparece na coluna
            Detalhe.
          </Aviso>
        )}
        {!ativo && c.falhas > 0 && (
          <Aviso tone="info">
            Falhas costumam ser erro de rede/servidor (use “Tentar de novo as falhas”) ou PDF sem
            Pix legível — nesse caso a chave pode ser colada na ficha do cliente (aba Clientes).
          </Aviso>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {filtros.map(([chave, rotulo, n]) => (
            <button
              key={chave}
              type="button"
              onClick={() => {
                setFiltro(chave);
                setLimite(POR_PAGINA);
              }}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                filtro === chave
                  ? "border-primary bg-primary-soft text-primary-strong"
                  : "border-border text-subtle hover:border-border-strong",
              )}
            >
              {rotulo} <span className="tabular-nums">({n})</span>
            </button>
          ))}
          <Busca
            value={busca}
            onChange={(e) => {
              setBusca(e.target.value);
              setLimite(POR_PAGINA);
            }}
            placeholder="Buscar arquivo, cliente ou código"
            aria-label="Buscar no relatório do lote"
            className="w-full sm:ml-auto sm:max-w-xs"
          />
        </div>

        <div className="border-border max-h-[32rem] overflow-auto rounded-md border">
          <table className="w-full min-w-[60rem] border-collapse text-left">
            <thead className="bg-surface sticky top-0 z-10">
              <tr className="border-border border-b">
                <th className="th-cell">Arquivo</th>
                <th className="th-cell">Situação</th>
                <th className="th-cell">Código (OS)</th>
                <th className="th-cell">Vencimento</th>
                <th className="th-cell">Valor</th>
                <th className="th-cell">Nome lido</th>
                <th className="th-cell">Pix</th>
                <th className="th-cell">Cliente</th>
                <th className="th-cell">Detalhe</th>
              </tr>
            </thead>
            <tbody>
              {visiveis.slice(0, limite).map((i) => {
                const lido =
                  i.situacao !== "fila" &&
                  i.situacao !== "lendo" &&
                  (i.pix || i.codigo || i.vencimento || i.valor || i.nomeLido);
                const motivo = descreverMotivoLeitura(i.motivo);
                return (
                  <tr key={i.id} className="border-border border-t align-top">
                    <td className="td-cell max-w-[16rem]">
                      <span className="block truncate" title={i.nome}>
                        {i.nome}
                      </span>
                    </td>
                    <td className="td-cell">
                      <StatusPill
                        tone={TOM[i.situacao]}
                        dot
                        pulse={i.situacao === "lendo" || i.situacao === "enviando"}
                      >
                        {ROTULO_SITUACAO[i.situacao]}
                      </StatusPill>
                    </td>
                    <td className="td-cell whitespace-nowrap font-mono text-xs tabular-nums">
                      {lido
                        ? (i.codigo ?? <span className="text-warning font-sans">não lido</span>)
                        : ""}
                    </td>
                    <td className="td-cell whitespace-nowrap text-xs tabular-nums">
                      {lido ? (i.vencimento ?? <span className="text-warning">não lido</span>) : ""}
                    </td>
                    <td className="td-cell whitespace-nowrap text-xs tabular-nums">
                      {lido ? (i.valor ?? <span className="text-subtle">—</span>) : ""}
                    </td>
                    <td className="td-cell max-w-[14rem] text-xs">
                      <span className="block truncate" title={i.nomeLido ?? undefined}>
                        {lido ? (i.nomeLido ?? <span className="text-subtle">—</span>) : ""}
                      </span>
                    </td>
                    <td className="td-cell text-xs">
                      {lido ? (
                        i.pix ? (
                          <span className="text-success">sim</span>
                        ) : (
                          <span className="text-warning">não</span>
                        )
                      ) : (
                        ""
                      )}
                    </td>
                    <td className="td-cell max-w-[12rem] text-xs">
                      <span className="block truncate" title={i.cliente ?? undefined}>
                        {i.cliente ??
                          (lido ? <span className="text-subtle">não vinculado</span> : "")}
                      </span>
                    </td>
                    <td className="td-cell min-w-[16rem] text-xs text-pretty">
                      {i.detalhe && (
                        <span
                          className={
                            i.situacao === "falha" ? "text-destructive" : "text-muted-foreground"
                          }
                        >
                          {i.detalhe}
                        </span>
                      )}
                      {motivo && <span className="text-warning block">{motivo}</span>}
                      {i.ms > 0 && (
                        <span className="text-subtle ml-1">({(i.ms / 1000).toFixed(1)}s)</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {visiveis.length === 0 && (
                <tr>
                  <td colSpan={9} className="text-subtle px-4 py-8 text-center text-sm">
                    Nenhum arquivo neste filtro.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {visiveis.length > limite && (
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="text-subtle">
              Mostrando {limite} de {visiveis.length}
            </span>
            <Botao tamanho="sm" variante="outline" onClick={() => setLimite((l) => l + POR_PAGINA)}>
              Mostrar mais
            </Botao>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

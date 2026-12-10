// [2026-12] Estado do relatório do lote na tela de Pix. Centenas de PDFs atualizam centenas de linhas várias vezes cada: as linhas ficam num
// ref (mutável, barato) e a tela re-renderiza no máximo a cada 150 ms, em vez de a cada mudança de cada arquivo.
import { useCallback, useMemo, useRef, useState } from "react";

import { novoItemLote, type ItemLote } from "@/lib/loteExtracao";

type Estado = { itens: ItemLote[]; arquivos: Map<number, File>; inicio: number; fim: number };

export function useLoteExtracao() {
  const ref = useRef<Estado>({ itens: [], arquivos: new Map(), inicio: 0, fim: 0 });
  const [versao, setVersao] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const agendar = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setVersao((v) => v + 1);
    }, 150);
  }, []);
  const agora = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setVersao((v) => v + 1);
  }, []);

  /** Novo lote: uma linha "na fila" por arquivo (os File ficam guardados para poder reprocessar os que falharam). */
  const iniciar = useCallback(
    (arquivos: File[]) => {
      ref.current = {
        itens: arquivos.map((f, i) => novoItemLote(i, f.name, f.size)),
        arquivos: new Map(arquivos.map((f, i) => [i, f])),
        inicio: Date.now(),
        fim: 0,
      };
      agora();
    },
    [agora],
  );

  /** Volta só estes itens para a fila (reprocessar falhas) sem apagar o resto do relatório. */
  const recolocarNaFila = useCallback(
    (ids: number[]) => {
      for (const id of ids) {
        const it = ref.current.itens[id];
        if (!it) continue;
        Object.assign(it, novoItemLote(id, it.nome, it.tamanho));
      }
      ref.current.inicio = Date.now();
      ref.current.fim = 0;
      agora();
    },
    [agora],
  );

  const atualizar = useCallback(
    (id: number, patch: Partial<ItemLote>) => {
      const it = ref.current.itens[id];
      if (it) Object.assign(it, patch);
      agendar();
    },
    [agendar],
  );

  const finalizar = useCallback(() => {
    ref.current.fim = Date.now();
    agora();
  }, [agora]);

  const limpar = useCallback(() => {
    ref.current = { itens: [], arquivos: new Map(), inicio: 0, fim: 0 };
    agora();
  }, [agora]);

  const arquivo = useCallback((id: number) => ref.current.arquivos.get(id), []);

  // eslint-disable-next-line react-hooks/exhaustive-deps -- `versao` é o gatilho: os itens mudam por dentro (ref)
  const itens = useMemo(() => [...ref.current.itens], [versao]);
  return {
    itens,
    inicio: ref.current.inicio,
    fim: ref.current.fim,
    iniciar,
    recolocarNaFila,
    atualizar,
    finalizar,
    limpar,
    arquivo,
  };
}

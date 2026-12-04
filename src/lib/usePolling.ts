// [2026-12] Polling que não desperdiça banda: auto-agendado (nunca empilha chamadas lentas), pausa com a aba
// escondida e retoma na hora quando ela volta. `tick` devolve o próximo intervalo em ms, ou `false` para parar.
import { useEffect, useRef } from "react";

export function usePolling(
  tick: () => Promise<number | false> | number | false,
  { ativo = true, primeiraAgora = false }: { ativo?: boolean; primeiraAgora?: boolean } = {},
  deps: ReadonlyArray<unknown> = [],
) {
  const tickRef = useRef(tick);
  tickRef.current = tick;

  useEffect(() => {
    if (!ativo || typeof document === "undefined") return;
    let cancelado = false;
    let parado = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let emVoo = false;
    let proximo = 3000;

    const agendar = (ms: number) => {
      clearTimeout(timer);
      if (cancelado || parado) return;
      timer = setTimeout(rodar, ms);
    };

    async function rodar() {
      if (cancelado || emVoo) return;
      if (document.visibilityState === "hidden") return; // volta pelo evento visibilitychange
      emVoo = true;
      try {
        const r = await tickRef.current();
        if (r === false) parado = true;
        else proximo = r;
      } catch {
        proximo = Math.min(proximo * 2, 30_000); // erro: recua em vez de martelar
      } finally {
        emVoo = false;
      }
      agendar(proximo);
    }

    const aoVoltar = () => {
      if (document.visibilityState === "visible" && !emVoo && !parado) {
        clearTimeout(timer);
        rodar();
      }
    };
    document.addEventListener("visibilitychange", aoVoltar);
    if (primeiraAgora) rodar();
    else agendar(proximo);

    return () => {
      cancelado = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", aoVoltar);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ativo, primeiraAgora, ...deps]);
}

import { useEffect, useMemo } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import type { RouteId } from "../../routes/route-table.ts";
import type { DirectRecords } from "./write.ts";
import { createUnconfirmedStore, createWriter, type Writer } from "./write.ts";

// 画面の書き込みの口を、画面を開いている間 1 つだけ作る。送信中の記録は、端末のデータを使えれば端末の保留の件の置き場に、
// 使えなければメモリに持つ。画面を離れたら待ちと送り直しを止め、このタブの記録のロックを放す

export type UseWriterOptions = { returnTo: string; routeProjectId?: string | null };

export function useWriter<R extends RouteId>(client: RouteClient<R>, io: ScreenIo, options: UseWriterOptions): Writer<R> {
  const { returnTo, routeProjectId = null } = options;
  const { writer, store, controller } = useMemo(() => {
    const controller = new AbortController();
    const store = createUnconfirmedStore({
      records: (io.device?.records ?? null) as DirectRecords | null,
      blind: window.localStorage,
      locks: navigator.locks,
      wallNow: () => io.clock.epochMs(),
      unload: window,
    });
    const writer = createWriter(client, io, { returnTo, store, routeProjectId, signal: controller.signal });
    return { writer, store, controller };
  }, [client, io, returnTo, routeProjectId]);
  useEffect(
    () => () => {
      controller.abort();
      void store.leave();
    },
    [controller, store],
  );
  return writer;
}

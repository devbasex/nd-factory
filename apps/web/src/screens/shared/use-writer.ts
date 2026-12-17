import { useEffect, useMemo } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { holdingSwitch, holdSwitch } from "../../ui/draft.ts";
import type { DirectRecords } from "./write.ts";
import { createUnconfirmedStore, createWriter, type Writer } from "./write.ts";

// 画面の書き込みの口を、画面を開いている間 1 つだけ作る。送信中の記録は、端末のデータを使えれば端末の保留の件の置き場に、
// 使えなければメモリに持つ。画面を離れたら待ちと送り直しを止め、このタブの記録のロックを放す

// frame は枠の操作で読み直す行（invitations.accept）のクライアント。無ければその行は読み直さずに判断できないとする
export type UseWriterOptions = { returnTo: string; routeProjectId?: string | null; frame?: RouteClient<"frame"> };

export function useWriter<R extends RouteId>(client: RouteClient<R>, io: ScreenIo, options: UseWriterOptions): Writer<R> {
  const { returnTo, routeProjectId = null, frame } = options;
  const { writer, store, controller } = useMemo(() => {
    const controller = new AbortController();
    const store = createUnconfirmedStore({
      records: (io.device?.records ?? null) as DirectRecords | null,
      blind: window.localStorage,
      locks: navigator.locks,
      wallNow: () => io.clock.epochMs(),
      unload: window,
      hold: holdSwitch,
    });
    const direct = createWriter(client, io, { returnTo, store, routeProjectId, signal: controller.signal, ...(frame === undefined ? {} : { frame }) });
    const writer: Writer<R> = {
      submit: (...args) => holdingSwitch(() => direct.submit(...args)),
      recheck: (...args) => holdingSwitch(() => direct.recheck(...args)),
      startAnew: (...args) => holdingSwitch(() => direct.startAnew(...args)),
    };
    return { writer, store, controller };
  }, [client, io, returnTo, routeProjectId, frame]);
  useEffect(
    () => () => {
      controller.abort();
      void store.leave();
    },
    [controller, store],
  );
  return writer;
}

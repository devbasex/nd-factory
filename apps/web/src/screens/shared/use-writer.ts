import { useEffect, useMemo } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { holdingSwitch, holdSwitch } from "../../ui/draft.ts";
import { announceWritten } from "./stale-reads.ts";
import type { DirectRecords, WriteOutcome } from "./write.ts";
import { createUnconfirmedStore, createWriter, type Writer } from "./write.ts";

// フロントの書き込みの口を、フロントを開いている間 1 つだけ作る。送信中の記録は、端末のデータを使えれば端末の保留の件の置き場に、
// 使えなければメモリに持つ。ページを離れたら待ちと送り直しを止め、このタブの記録のロックを放す。
// サーバーが答えた（確定・拒否・結果が分からない）書き込みは、書いた後の読み直しの表（stale-reads.ts）に従って開いている読み出しへ知らせる

// サーバーの状態が変わったかもしれない結果
const ANSWERED: ReadonlySet<WriteOutcome["kind"]> = new Set(["confirmed", "rejected", "unconfirmed"]);

async function announced<T extends WriteOutcome | WriteOutcome[]>(op: string, going: Promise<T>): Promise<T> {
  const outcome = await going;
  const all: WriteOutcome[] = Array.isArray(outcome) ? outcome : [outcome];
  if (all.some(({ kind }) => ANSWERED.has(kind))) announceWritten(op);
  return outcome;
}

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
      submit: (op, values, ctx) => holdingSwitch(() => announced(op, direct.submit(op, values, ctx))),
      submitAll: (op, ctxs) => holdingSwitch(() => announced(op, direct.submitAll(op, ctxs))),
      recheck: (pending) => holdingSwitch(() => announced(pending.operation, direct.recheck(pending))),
      startAnew: (from) => holdingSwitch(() => announced("op" in from ? from.op : from.operation, direct.startAnew(from))),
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

import { routeClientOf, type ScreenIo } from "../../app/operations.ts";
import type { ApiSender } from "../../offline/api-transport.ts";
import type { HeldItem } from "../../offline/held-store.ts";
import { ROUTES, type RouteId } from "../../routes/route-table.ts";
import { announceWritten } from "./stale-reads.ts";
import { createUnconfirmedStore, createWriter, type DirectRecords, rereadOf, type UnconfirmedWrite } from "./write.ts";

// 結果の分からないまま残った直の送信の記録を、フロントが自分で確かめ直す（web-data.md の「結果の分からない送信の確かめ直し」）。
// つながったとき・ページを開いたとき・保留の一覧を開いたときに呼ぶ。確かめ方は押した所の「確かめ直す」（Writer.recheck）と同じで、
// 冪等キーと本文があり期限の内なら同じキーで 1 回だけ送り直し、そうでなければ対象を読み直す。新しいキーは作らない。
// 別のタブが確かめている記録（ロックが取れない）は飛ばす

// 記録の操作を送れて、読み直す操作も読めるルート。無ければ確かめない
function routeOf(op: string): RouteId | undefined {
  const rule = rereadOf(op);
  return ROUTES.find((r) => r.operations.includes(op) && (rule === undefined || rule.via === "frame" || r.operations.includes(rule.read)))?.id;
}

// 保留の件のうち、フロントから直に送った記録
const directOf = (item: HeldItem): UnconfirmedWrite[] => {
  const write = item.kind === "direct" ? (item.body as { direct?: UnconfirmedWrite } | null)?.direct : undefined;
  return write === undefined ? [] : [write];
};

export type HeldRecheckDeps = {
  io: ScreenIo;
  send: ApiSender;
  // 保留の件。どこかのタブが送っている最中の記録は除いてある
  list: () => Promise<HeldItem[]>;
  locks: Pick<LockManager, "request">;
  blind: Pick<Storage, "getItem" | "setItem">;
  // 認証を取り直せずサインインへ移るときに戻る場所
  returnTo: string;
};

export async function recheckHeld(d: HeldRecheckDeps): Promise<void> {
  const records = (d.io.device?.records ?? null) as DirectRecords | null;
  if (records === null || !d.io.online()) return;
  const writes = (await d.list()).flatMap(directOf);
  if (writes.length === 0) return;
  const store = createUnconfirmedStore({ records, blind: d.blind, locks: d.locks, wallNow: () => d.io.clock.epochMs() });
  try {
    for (const write of writes) {
      const route = routeOf(write.operation);
      if (route === undefined) continue;
      const writer = createWriter(routeClientOf(route, d.send), d.io, { returnTo: d.returnTo, store, routeProjectId: write.projectId });
      // 1 件の失敗で、ほかの記録の確かめ直しを止めない
      const outcome = await writer.recheck(write).catch(() => null);
      if (outcome === null) continue;
      // 届いたか、対象が変わったと分かった。開いている読み出しへ知らせる
      if (outcome.kind === "confirmed" || outcome.kind === "unconfirmed") announceWritten(write.operation);
    }
  } finally {
    await store.leave();
  }
}

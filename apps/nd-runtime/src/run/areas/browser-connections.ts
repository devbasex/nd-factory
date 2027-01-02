import { browserConnectionsCreateResponse, browserConnectionsGetResponse } from "@nd-factory/contracts/machine-endpoint";
import { type BrowserConnectionAsk, type BrowserConnectionOutcome, browserConnectionAsksOf, writeBrowserConnectionOutcome } from "../../nd-browser.ts";
import { createWithdrawableQueue } from "../../session-messages.ts";
import { failedOf } from "../../rejected-requests.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { SendFailure, Step } from "../link.ts";

/** API がこの操作をまだ持たないか、フィーチャートグルが Off（`feature_disabled`）。どちらも 404 で返る */
const NOT_OFFERED = 404;
/** 同じ 404 でも、動いているセッションが見つからないという断り。使えないとは伝えず、理由のまま返す */
const NO_SESSION = "not_found";

/** セッションの中の `nd-browser` の頼み（つなぐ・直前に切れた理由を読む。detail/nd-browser.md）。1 件ずつ API へ送り、結果をコンテナへ書き戻す */
export function createArea({ base: { log }, link: { exchange, finish }, sessions }: RunContext): RunArea {
  const asks = createWithdrawableQueue<BrowserConnectionAsk>();

  /** 結果をコンテナへ書き戻す。目的とオリジンは記録に書かない */
  const settle = async (item: BrowserConnectionAsk, outcome: BrowserConnectionOutcome): Promise<void> => {
    const place = (await sessions.places()).find((p) => p.container_id === item.session_id);
    if (place !== undefined) await writeBrowserConnectionOutcome(sessions.jobs, place.container_id, item.request_id, outcome);
    asks.settle(item);
    log("browser_connection_asked", { session_id: item.session_id, result: outcome.result });
  };
  const refusalOf = (failed: SendFailure): BrowserConnectionOutcome | null =>
    failed.kind !== "rejected" ? null : failed.status === NOT_OFFERED && failed.reason !== NO_SESSION ? { result: "unavailable" } : failedOf(failed);

  type Answer = { readonly outcome: BrowserConnectionOutcome | null; readonly failed: SendFailure | null };
  const readStatus = async (session_id: string): Promise<Answer> => {
    // 断られても、ここでは何もしない: 断られた理由を結果にして返し、呼び手がコマンドへ書き戻す
    const { data, failed } = await exchange("browser_connections", "browser_connections/get", { session_id }, browserConnectionsGetResponse, [session_id], () => undefined);
    if (data === null) return { outcome: refusalOf(failed), failed };
    return { outcome: { result: "status", ended: data.ended, waiting: data.waiting }, failed };
  };

  const doBrowserConnections = async (): Promise<Step> => {
    const item = asks.next();
    if (item === null) return {};
    if ("op" in item) {
      const { outcome, failed } = await readStatus(item.session_id);
      if (outcome !== null) await settle(item, outcome);
      return await finish(outcome?.result === "unavailable" ? null : failed);
    }
    const generation = sessions.generations.of(item.session_id);
    if (generation === null) {
      await settle(item, { result: "restart" });
      return {};
    }
    // 断られても、ここでは何もしない: 下で、送れなかった結果をコマンドへ書き戻し、依頼を片付ける
    const { data, failed } = await exchange("browser_connections", "browser_connections/create", { session_id: item.session_id, generation, purpose: item.purpose, origins: item.origins }, browserConnectionsCreateResponse, [item.session_id], () => undefined);
    const outcome = data !== null ? ({ result: "asked", connection_id: data.connection_id } as const) : refusalOf(failed);
    if (outcome !== null) await settle(item, outcome);
    // 使えないと分かった答えは失敗に数えず、次の頼みを待たせない
    return await finish(outcome?.result === "unavailable" ? null : failed);
  };
  return {
    steps: { browser_connections: doBrowserConnections },
    due: () => ({ browserConnectionsDue: asks.next() !== null }),
    readRequests: async (reading) => asks.replace(reading.container_id, browserConnectionAsksOf(reading)),
  };
}

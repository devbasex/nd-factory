import { useContext, useEffect, useState } from "react";
import type { ScreenDevice } from "../../app/device-view.ts";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { RouteClient } from "../../app/operations.ts";
import { PollingShownContext, startForegroundPolling } from "../shared/foreground-polling.ts";
import { onStaleReads } from "../shared/stale-reads.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import type { AcceptanceList } from "./acceptance-view.ts";
import { pageOf } from "./session-chain.ts";

// セッションの受け入れテストの一覧の読み出し（#2522）。進捗のカードと受け入れテストの詳細が、見えている間だけ読む

/** 受け入れテストの一覧を読む間隔。nd ランタイムは 1 分ごとと、答えが変わったときに送る */
const TESTS_POLL_MS = 30_000;

export type AcceptanceSource = { client: RouteClient<"R17">; device: ScreenDevice | null; machineId: string; containerId: string };
/** isRead は、サーバーから読めたか。偽の間の lists は、端末に残した最後の一覧か空 */
type AcceptanceTests = { lists: readonly AcceptanceList[]; isRead: boolean };
type Stored = { items: readonly AcceptanceList[] };

/** 全部のページを読む。セッションが無いか、フィーチャートグルが Off になっていれば空 */
async function readLists({ client, machineId, containerId }: AcceptanceSource): Promise<readonly AcceptanceList[]> {
  const items: AcceptanceList[] = [];
  let cursor: string | null = null;
  do {
    const page: ReturnType<typeof pageOf<AcceptanceList>> = pageOf<AcceptanceList>(await client.call("acceptance_tests.list", [{ machine_id: machineId as never, session_id: containerId as never, ...(cursor === null ? {} : { cursor }) }]));
    if (page.kind === "error") throw new Error("read");
    if (page.kind !== "ok") return [];
    items.push(...page.items);
    cursor = page.next;
  } while (cursor !== null);
  return items;
}

const NOTHING: AcceptanceTests = { lists: [], isRead: false };

/** セッションの受け入れテストの一覧。読めるまでと、つながらない間は、端末に残した最後の一覧。フィーチャートグルが Off の間は読まず、空にする */
export function useAcceptanceTests(source: AcceptanceSource): AcceptanceTests {
  const on = useContext(FeatureFlagsContext).get("acceptance_tests") === true;
  const { client, device, machineId, containerId } = source;
  const target = `${machineId}/${containerId}`;
  const shown = useContext(PollingShownContext);
  const [read, setRead] = useState<({ target: string } & AcceptanceTests) | null>(null);
  useEffect(() => {
    if (!on || device === null) return;
    return untilCleanup(device.readSnapshot("acceptance-tests", target), (found) => {
      if (found.kind === "value") setRead((prev) => (prev?.target === target ? prev : { target, lists: (found.value as Stored).items, isRead: false }));
    });
  }, [on, device, target]);
  // 始めた・取り下げた・答えたら、次の間隔を待たずに読み直す
  const [stale, setStale] = useState(0);
  useEffect(() => onStaleReads(["acceptance_tests.list"], () => setStale((count) => count + 1)), []);
  useEffect(() => {
    if (!on || !shown) return;
    let alive = true;
    let saved = "";
    const stop = startForegroundPolling(async (_resumed, signal) => {
      const items = await readLists({ client, device, machineId, containerId });
      if (!alive || signal.aborted) return;
      setRead({ target, lists: items, isRead: true });
      // 変わったときだけ、暗号化して置き直す
      const text = JSON.stringify(items);
      if (text === saved) return;
      saved = text;
      await device?.remember("acceptance-tests", { items } satisfies Stored, target);
    }, TESTS_POLL_MS);
    return () => {
      alive = false;
      stop();
    };
  }, [on, shown, client, device, machineId, containerId, target, stale]);
  return on && read?.target === target ? read : NOTHING;
}

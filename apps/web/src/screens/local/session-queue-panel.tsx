import { type ComponentProps, useContext, useEffect, useState } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import type { RouteClient } from "../../app/operations.ts";
import { PollingShownContext, startForegroundPolling } from "../shared/foreground-polling.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import type { AcceptanceList } from "./acceptance-view.ts";
import { QueuePanelBody } from "./queue-panel.tsx";
import { pageOf } from "./session-chain.ts";

// セッションの進捗のパネル。受け入れテストの一覧（#2522）は、パネルが見えている間だけ読むので、パネルの中身と一緒に持つ

/** 受け入れテストの一覧を読む間隔。nd ランタイムは 1 分ごとと、答えが変わったときに送る */
const TESTS_POLL_MS = 30_000;

type Source = { client: RouteClient<"R17">; device: ScreenDevice | null; machineId: string; containerId: string };
type Stored = { items: readonly AcceptanceList[] };

/** 全部のページを読む。セッションが無いか、フィーチャートグルが Off になっていれば空 */
async function readLists({ client, machineId, containerId }: Source): Promise<readonly AcceptanceList[]> {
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

/** セッションの受け入れテストの一覧。読めるまでと、つながらない間は、端末に残した最後の一覧。on が偽なら読まず、空にする */
function useAcceptanceTests(source: Source, on: boolean): readonly AcceptanceList[] {
  const { client, device, machineId, containerId } = source;
  const target = `${machineId}/${containerId}`;
  const shown = useContext(PollingShownContext);
  const [read, setRead] = useState<{ target: string; items: readonly AcceptanceList[] } | null>(null);
  useEffect(() => {
    if (!on || device === null) return;
    return untilCleanup(device.readSnapshot("acceptance-tests", target), (found) => {
      if (found.kind === "value") setRead((prev) => (prev?.target === target ? prev : { target, items: (found.value as Stored).items }));
    });
  }, [on, device, target]);
  useEffect(() => {
    if (!on || !shown) return;
    let alive = true;
    let saved = "";
    const stop = startForegroundPolling(async () => {
      const items = await readLists({ client, device, machineId, containerId });
      if (!alive) return;
      setRead({ target, items });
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
  }, [on, shown, client, device, machineId, containerId, target]);
  return on && read?.target === target ? read.items : [];
}

export function SessionQueuePanel({ client, device, machineId, containerId, ...panel }: Source & Omit<ComponentProps<typeof QueuePanelBody>, "acceptance">) {
  const on = useContext(FeatureFlagsContext).get("acceptance_tests") === true;
  return <QueuePanelBody {...panel} acceptance={useAcceptanceTests({ client, device, machineId, containerId }, on)} />;
}

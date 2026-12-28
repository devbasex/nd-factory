import { useEffect, useState } from "react";
import { STATE_TARGET } from "../../app/device-copies.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import { untilCleanup } from "./until-cleanup.ts";

export type Opened = { machine_id: string; container_id: string; session_id: string };

const openedOf = (value: unknown): Opened | null => {
  const found = value as Partial<Opened> | null;
  // 前の版のフロントは、別の形の値（オーガナイザーの ID）を置いていた
  return typeof found?.machine_id === "string" && typeof found.container_id === "string" && typeof found.session_id === "string" ? (found as Opened) : null;
};

// 端末に残した、最後に開いたセッション。読み終わるまでは undefined、無ければ null
export function useLastOpened(device: ScreenDevice | null, opening: boolean): Opened | null | undefined {
  const [read, setRead] = useState<{ device: ScreenDevice; opened: Opened | null } | null>(null);
  useEffect(() => {
    if (device === null) return;
    return untilCleanup(
      device.readSnapshot("last-conversation", STATE_TARGET),
      (found) => setRead({ device, opened: found.kind === "value" ? openedOf(found.value) : null }),
      () => setRead({ device, opened: null }),
    );
  }, [device]);
  if (device === null) return opening ? undefined : null;
  return read?.device === device ? read.opened : undefined;
}

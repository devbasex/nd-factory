import { createContext, useEffect } from "react";
import type { ScreenDevice } from "../../app/device-view.ts";
import type { SessionFeed } from "../local/session-feed.ts";
import { forgetRemovedStatuses } from "./status-copies.ts";
import type { StatusClient } from "./status-link.ts";

/** 「ステータス」パネルが使う口。device は端末のデータを使えない間は null、online はフロントがつながっているか */
export type StatusSource = { readonly client: StatusClient; readonly device: ScreenDevice | null; readonly online: boolean };

/** パネルの配置は枠の外から描くので、口は文脈で渡す。ログインの間に 1 つだけ置く（app/resident-parts.tsx） */
export const StatusSourceContext = createContext<StatusSource | null>(null);

/** 登録を解除した所有PC の、端末に残した最後の値を消す。パネルを開いていなくても消す */
export function useForgetRemovedStatuses(device: ScreenDevice | null, { kind, isFresh, machines }: Pick<SessionFeed, "kind" | "isFresh" | "machines">): void {
  // 写しの一覧では、消えたかを決めない
  const registered = kind === "ready" && isFresh ? JSON.stringify(machines.map(({ machine_id }) => machine_id).sort()) : null;
  useEffect(() => {
    if (device === null || registered === null) return;
    // 消せなくても、次に一覧が変わるか開き直したときに消す
    void forgetRemovedStatuses(device, JSON.parse(registered) as string[]).catch(() => {});
  }, [device, registered]);
}

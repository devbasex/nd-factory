import { useContext, useMemo, useState } from "react";
import { createClock } from "@nd-factory/core/clock";
import { sameSession } from "../offline/api-transport.ts";
import { createScreenIo, type ScreenAuth, type ScreenIo } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { DeviceContext, DeviceOpeningContext } from "./device-context.ts";

// 起動が返した API の出所のセッションで照合する、フロントの認証の扱い。token を取り直せなければサインインをやり直す
function readyAuth(state: ReadyState): ScreenAuth {
  const { opened } = state.api;
  return {
    current: () => (opened.userId === "" ? null : opened),
    isCurrent: async (owner) => {
      const now = await state.api.session().catch(() => null);
      return now !== null && sameSession(now, owner) && sameSession(owner, opened);
    },
    refresh: () => state.api.refresh(),
    signin: () => state.relogin(),
    sessionEnded: () => state.relogin(),
  };
}

// フロントの読み書きが使う口。端末のデータを開いたら作り直す
export function useScreenIo(deps: AppDeps, state: ReadyState): ScreenIo {
  const device = useContext(DeviceContext)?.screen ?? null;
  const opening = useContext(DeviceOpeningContext);
  const [send] = useState(() => deps.sender(state.api));
  const [auth] = useState(() => (deps.screenAuth ?? readyAuth)(state));
  return useMemo(
    () =>
      createScreenIo({
        send,
        online: () => deps.connectivity.online(),
        device,
        deviceWaiting: () => opening,
        postForm: deps.postForm,
        download: deps.download,
        auth,
        clock: deps.clock ?? createClock(),
        perfNow: () => performance.now(),
        // 承認の依頼の答えに出る名前は、表示名、無ければ利用者の ID（API の answered_by_name と同じ決め方）
        selfName: () => (state.self.kind === "ok" ? state.self.user.display_name || state.self.user.id : null),
      }),
    [send, auth, device, opening, deps.connectivity, deps.clock, deps.postForm, deps.download, state.self],
  );
}

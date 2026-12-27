import { useContext, useState } from "react";
import { LocalSessionScreen } from "../../screens/local/local-session.tsx";
import type { SessionIds } from "../../ui/panels.ts";
import { PanelLocation } from "../../screens/shared/location-at.tsx";
import type { FrameSessions } from "../../ui/frame/frame-chat.tsx";
import { type FrameState, routeClientOf, type ScreenIo } from "../operations.ts";
import type { AppDeps, ReadyState } from "../app-deps.ts";
import { DeviceOpeningContext } from "../device-context.ts";
import { FrameSourceContext, frameStateOf } from "../frame-data.ts";
import { GuardedScreen, SESSION_ROUTE } from "../guarded-screen.tsx";
import { selfIdOf } from "../route-screen.tsx";
import type { PanelInput } from "../session-panels.ts";
import { useLeave } from "../signout-screens.tsx";

/**
 * チャットのタブ（パネルの配置で描く幅。docs/nd-factory/panel-layout.md の「セッションのタブ」）の 1 つの会話。
 * URL の会話を描く R17 の部品と同じクライアント・枠の値・読み直しの境目で、タブの会話を描く
 */
function SessionTabScreen({ deps, state, io, ids }: { deps: AppDeps; state: ReadyState; io: ScreenIo; ids: SessionIds }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const onDeleted = useLeave();
  const params = { machineId: ids.machine_id, containerId: ids.container_id, sessionId: ids.session_id };
  const frame: FrameState = { ...frameStateOf(source, "R17", params), deviceOpening };
  return (
    <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
      {(used) => <LocalSessionScreen client={client} io={used} role={frame.role(null)} frame={frame} self={selfIdOf(state)} params={params} onDeleted={onDeleted} />}
    </GuardedScreen>
  );
}

// 設定のパネルにフォーカスがある間も、前に見ていた会話は開いたときの URL の値のまま描く
export const panelOf = ({ deps, state, io, visitOf }: PanelInput): Pick<FrameSessions, "render"> => ({
  render: (ids) => (
    <PanelLocation location={visitOf(ids)}>
      <SessionTabScreen deps={deps} state={state} io={io} ids={ids} />
    </PanelLocation>
  ),
});

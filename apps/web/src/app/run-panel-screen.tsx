import { type FunctionComponent, useContext, useState } from "react";
import { idsOfPath } from "../screens/frame/dock-places.ts";
import { type FrameState, routeClientOf, type RouteScreenProps } from "./operations.ts";
import { DeviceOpeningContext } from "./device-context.ts";
import { FrameSourceContext, frameStateOf } from "./frame-data.ts";
import { GuardedScreen, SESSION_ROUTE } from "./guarded-screen.tsx";
import { type ScreenProps, selfIdOf } from "./route-screen.tsx";

/** 実行の詳細か受け入れテストの詳細のタブ（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」）1 つの中身。screen は中身の部品。会話のルート（R17）の操作で、会話のタブから離して描く */
export function RunPanelScreen({ deps, state, io, path, screen: Screen }: Pick<ScreenProps, "deps" | "state" | "io"> & { path: string; screen: FunctionComponent<RouteScreenProps<"R17">> }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const ids = idsOfPath(path);
  if (ids === null) return null;
  const params = { machineId: ids.machine_id, containerId: ids.container_id, sessionId: ids.session_id };
  const frame: FrameState = { ...frameStateOf(source, "R17", params), deviceOpening };
  return (
    <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
      {(used) => <Screen client={client} io={used} role={frame.role(null)} frame={frame} self={selfIdOf(state)} params={params} />}
    </GuardedScreen>
  );
}

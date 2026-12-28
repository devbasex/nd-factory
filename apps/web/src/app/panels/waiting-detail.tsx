import { useContext } from "react";
import type { FrameSessions } from "../../ui/frame/frame-chat.tsx";
import type { FrameState } from "../operations.ts";
import { DeviceOpeningContext } from "../device-context.ts";
import { FrameSourceContext, frameStateOf } from "../frame-data.ts";
import { APPROVALS_ROUTE, GuardedScreen } from "../guarded-screen.tsx";
import type { ScreenProps } from "../route-screen.tsx";
import { ApprovalsRoute } from "../route-screens/R16.tsx";
import type { PanelInput } from "../session-panels.ts";

/** 承認待ちの詳細のタブ（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」）1 つの中身。R16 のページと同じ部品で描き、出す行は中身が読む場所（PlaceContext）で決まる */
function WaitingPanelScreen({ io, ...props }: Pick<ScreenProps, "deps" | "state" | "io" | "online">) {
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const frame: FrameState = { ...frameStateOf(source, "R16", {}), deviceOpening };
  return (
    <GuardedScreen route={APPROVALS_ROUTE} io={io} reload={props.deps.reload}>
      {(used) => <ApprovalsRoute {...props} route={APPROVALS_ROUTE} frame={frame} io={used} params={{}} />}
    </GuardedScreen>
  );
}

export const panelOf = ({ deps, state, io, online }: PanelInput): Pick<FrameSessions, "waiting"> => ({
  waiting: () => <WaitingPanelScreen deps={deps} state={state} io={io} online={online} />,
});

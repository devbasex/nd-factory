import { AcceptanceDetailScreen } from "../../screens/local/acceptance-detail.tsx";
import type { FrameSessions } from "../../ui/frame/frame-chat.tsx";
import { RunPanelScreen } from "../run-panel-screen.tsx";
import type { PanelInput } from "../session-panels.ts";

export const panelOf = ({ deps, state, io }: PanelInput): Pick<FrameSessions, "test"> => ({
  test: (path) => <RunPanelScreen deps={deps} state={state} io={io} path={path} screen={AcceptanceDetailScreen} />,
});

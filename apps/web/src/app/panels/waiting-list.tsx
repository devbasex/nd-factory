import { WaitingSide } from "../../screens/waiting-list.tsx";
import type { FrameSessions } from "../../ui/frame/frame-chat.tsx";
import { APPROVALS_ROUTE, GuardedScreen } from "../guarded-screen.tsx";
import type { ScreenProps } from "../route-screen.tsx";
import { useApprovalsSource } from "../route-screens/R16.tsx";
import type { PanelInput } from "../session-panels.ts";

/** サイドバー（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」）に出す承認待ちの一覧 */
function WaitingSideScreen({ deps, state, io }: Pick<ScreenProps, "deps" | "state" | "io">) {
  const source = useApprovalsSource({ deps, state });
  return (
    <GuardedScreen route={APPROVALS_ROUTE} io={io} reload={deps.reload}>
      {(used) => <WaitingSide {...source} io={used} />}
    </GuardedScreen>
  );
}

export const panelOf = ({ deps, state, io }: PanelInput): Pick<FrameSessions, "waitingList"> => ({
  waitingList: () => <WaitingSideScreen deps={deps} state={state} io={io} />,
});

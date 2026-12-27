import { useContext, useState } from "react";
import { SessionFeedContext } from "../../screens/local/session-feed.ts";
import { PastSessionsScreen } from "../../screens/local/past-sessions.tsx";
import { routeClientOf } from "../operations.ts";
import { FrameChoiceContext, seatedTeam } from "../frame-choice.ts";
import type { ScreenProps } from "../route-screen.tsx";

// 過去のセッション（R25）。一覧は枠が読み、左の列と同じチームで絞る
export function RouteScreen({ deps, state, io }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R25", deps.sender(state.api)));
  const feed = useContext(SessionFeedContext);
  const { teamId } = useContext(FrameChoiceContext);
  return <PastSessionsScreen client={client} io={io} teamId={seatedTeam(feed, teamId)} />;
}

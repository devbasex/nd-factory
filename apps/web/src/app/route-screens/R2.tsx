import { useState } from "react";
import { HomeScreen } from "../../screens/frame/home.tsx";
import { routeClientOf } from "../operations.ts";
import type { ScreenProps } from "../route-screen.tsx";

// 最初のページ（R2）。一覧は枠が読む。席を持つチームが 0 件のときに開くチームの作成（teams.create）は、R9 のクライアントで送る
export function RouteScreen({ deps, state, frame, io, online }: ScreenProps) {
  const [teamClient] = useState(() => routeClientOf("R9", deps.sender(state.api)));
  return <HomeScreen teamClient={teamClient} io={io} frame={frame} online={online} />;
}

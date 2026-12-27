import { lazy, useState } from "react";
import { frameClientOf, routeClientOf } from "../operations.ts";
import { type ScreenProps, selfIdOf } from "../route-screen.tsx";

// 設定の「チーム」（R9）は、オフラインで読めず開く回数も少ないので、分けて読み込む。中の項目のページもさらに分ける。
// 分けたチャンクも Service Worker が事前に保存する
const TeamScreen = lazy(async () => ({ default: (await import("../../screens/team.tsx")).TeamScreen }));

// チーム。招待の受け入れの確定を、本人の所属だけを返す枠の操作（teams.list）で確かめる口も渡す
export function RouteScreen({ deps, state, frame, io, params }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R9", deps.sender(state.api)));
  const [frameClient] = useState(() => frameClientOf(deps.sender(state.api)));
  const self = selfIdOf(state);
  return <TeamScreen client={client} io={io} role={frame.role(null)} frame={frame} self={self} params={params} frameClient={frameClient} />;
}

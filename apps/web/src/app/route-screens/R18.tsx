import { useState } from "react";
import { SetupScreen } from "../../screens/setup/setup.tsx";
import { routeClientOf } from "../operations.ts";
import type { ScreenProps } from "../route-screen.tsx";

// サインイン直後のセットアップ（R18）。ステップの状態は Ready が読み、文脈で受ける。
// 各ステップを R18 の中で済ませるので、GitHub App の導入とプロジェクトの作成（R9）・PC の登録（R20）・セッションの開始（R2）・進め方の選択（R14）の口も渡す
export function RouteScreen({ deps, state, frame, io, online }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R18", deps.sender(state.api)));
  const [clients] = useState(() => ({ team: routeClientOf("R9", deps.sender(state.api)), machine: routeClientOf("R20", deps.sender(state.api)), session: routeClientOf("R2", deps.sender(state.api)), account: routeClientOf("R14", deps.sender(state.api)) }));
  return <SetupScreen client={client} clients={clients} io={io} frame={frame} online={online} />;
}

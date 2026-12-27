import { type ReactNode, useState } from "react";
import type { RouteDef, RouteId } from "../routes/route-table.ts";
import { type FrameState, routeClientOf, type RouteParams, type RouteScreenProps, type ScreenIo } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";

export type ScreenProps = { route: RouteDef; deps: AppDeps; state: ReadyState; frame: FrameState; online: boolean; io: ScreenIo; params: RouteParams };

// 自分の利用者の ID。起動が読めなければ、フロントを開いたセッションの持ち主で決める
export const selfIdOf = (state: ReadyState): string | null =>
  state.self.kind === "ok" ? state.self.user.id : state.api.opened.userId || null;

// ルートごとのクライアントと役割を組み、機能のページへ渡す
export function routed<R extends RouteId>(id: R, Body: (p: RouteScreenProps<R>) => ReactNode) {
  return function Routed({ deps, state, frame, io, params }: ScreenProps) {
    const [client] = useState(() => routeClientOf(id, deps.sender(state.api)));
    const self = selfIdOf(state);
    return <Body client={client} io={io} role={frame.role(null)} frame={frame} self={self} params={params} />;
  };
}

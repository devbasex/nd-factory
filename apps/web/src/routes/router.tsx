import type { ReactNode } from "react";
import { createBrowserRouter, Navigate, type RouteObject } from "react-router";
import { type RouteDef, type RouteId, ROUTES } from "./route-table.ts";

// ルートマップの表の行からルートを作る。表に無い path は unknown を出す。無ければ、履歴を置き換えて / へ移す

// ページの工場は、ルートの ID で絞ったルートの行を受ける。ページはその ID のクライアント（RouteClient<R>）を組める
export type ScreenFactory = <R extends RouteId>(route: RouteDef<R>) => ReactNode;

type Create = (routes: RouteObject[]) => ReturnType<typeof createBrowserRouter>;

// failed は、フロントの外の枠まで描けなかったときの表示。無ければ React Router の既定の英語の文になる。
// unknown は表に無い path の表示。やめたルートの古い URL を新しい場所へ移す口を、起動の組み立てが渡す
export function createAppRouter(screens: ScreenFactory, failed: ReactNode, create: Create = createBrowserRouter, unknown: ReactNode = <Navigate to="/" replace />) {
  return create([
    ...ROUTES.map((route) => ({ id: route.id, path: route.path, element: screens(route), errorElement: failed })),
    { path: "*", element: unknown },
  ]);
}

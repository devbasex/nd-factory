import type { ReactNode } from "react";
import type { RouteId } from "../routes/route-table.ts";
import type { ScreenProps } from "./route-screen.tsx";

const SCREEN_FILES = import.meta.glob<(p: ScreenProps) => ReactNode>("./route-screens/R*.tsx", { eager: true, import: "RouteScreen" });

/**
 * ルートごとの機能のページ。route-screens/ の「ルートの ID.tsx」が 1 件で、書き出しの RouteScreen がページの部品である。
 * R1 のほかのルートをすべて持つ（R1 は枠の外のサインインのページ。欠けと余りは test/screens.test.tsx が落とす）
 */
export const SCREENS = Object.fromEntries(
  Object.entries(SCREEN_FILES).map(([path, screen]) => [path.slice("./route-screens/".length, -".tsx".length), screen]),
) as Readonly<Record<Exclude<RouteId, "R1">, (p: ScreenProps) => ReactNode>>;

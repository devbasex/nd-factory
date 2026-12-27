import { lazy } from "react";
import { routed } from "../route-screen.tsx";

// ndf-home のリポジトリのテーマは、文書ビューアと同じ Markdown の部品を使うので、分けて読み込む
const ThemeScreen = lazy(async () => ({ default: (await import("../../screens/work/theme.tsx")).ThemeScreen }));

export const RouteScreen = routed("R24", ThemeScreen);

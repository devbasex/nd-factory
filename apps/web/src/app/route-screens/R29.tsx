import { lazy } from "react";
import { routed } from "../route-screen.tsx";

// 接続専用のページ（R29）は、フィーチャートグルが On の人が、アプリの窓から開くときにだけ使う
const BrowserPageScreen = lazy(async () => ({ default: (await import("../../screens/local/browser-page.tsx")).BrowserPageScreen }));

export const RouteScreen = routed("R29", BrowserPageScreen);

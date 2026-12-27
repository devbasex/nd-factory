import { lazy } from "react";
import { routed } from "../route-screen.tsx";

// 文書ビューア（R22）は、Markdown と色分けの部品が大きいので分けて読み込む
const DocumentsPage = lazy(async () => ({ default: (await import("../../screens/documents/documents.tsx")).DocumentsPage }));

export const RouteScreen = routed("R22", DocumentsPage);

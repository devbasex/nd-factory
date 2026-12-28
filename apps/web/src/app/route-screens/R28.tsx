import { lazy } from "react";
import { routed } from "../route-screen.tsx";

// 1 つのプロジェクトの設定も、一覧（R27）と同じく分けて読み込む
const ProjectScreen = lazy(async () => ({ default: (await import("../../screens/projects.tsx")).ProjectScreen }));

export const RouteScreen = routed("R28", ProjectScreen);

import { lazy } from "react";
import { routed } from "../route-screen.tsx";

// 設定の「プロジェクト」の一覧は、設定の「チーム」（R9）と同じ理由で、分けて読み込む
const ProjectsScreen = lazy(async () => ({ default: (await import("../../screens/projects.tsx")).ProjectsScreen }));

export const RouteScreen = routed("R27", ProjectsScreen);

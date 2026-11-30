import { z } from "zod";
import { idOf } from "../ids.ts";

// チームの設定を読む操作のアイテム（usage.get・execution_settings.get）。チームのルート（R11・R12）はチームの ID で、
// プロジェクトのルート（スプリントを始める R4）はプロジェクトの ID で指し、サーバーはそのプロジェクトの今の割り当て先のチームを読む。
// R4 の操作の一覧にはプロジェクトの 1 件の読み出しが無く、画面はチームの ID を知らないため
export const teamScopeItem = z.union([z.strictObject({ team_id: idOf("team") }), z.strictObject({ project_id: idOf("prj") })]);

// teams.list の見本のチーム
export const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";

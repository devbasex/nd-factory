import { z } from "zod";

// WebSocket の通知。input は渡す前の入力があること、session はセッションのコンテナの指示があること、auth は NDF の認証のログインがあること、
// update は持ち主が nd ランタイムの更新を求めたこと、settings は持ち主が ndf設定のページで見る場所を開いたか、設定を変えたこと、stop は休ませる・戻す操作があること、wake は見ている人が来たことだけを知らせる
export const socketMessage = z.strictObject({ type: z.enum(["wake", "input", "session", "auth", "update", "settings", "stop"]) });
export type SocketMessage = z.infer<typeof socketMessage>;

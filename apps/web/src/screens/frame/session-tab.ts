import { createContext } from "react";

// チャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）の中で、会話の部品が読む値。
// パネルの配置で描く幅（1024 px 以上）のチャットのタブだけで渡し、ほかの幅と URL の会話の部品では null（URL の会話を 1 つだけ描く）

export type SessionTab = {
  // このタブの会話のパス（R17）
  path: string;
  // 会話の組で見ている会話か。URL がこの会話を指しているか、設定のパネルにフォーカスがある間は、その前に見ていた会話。
  // URL の後ろの値（?panel= など）と補助パネルは、この会話だけが使う
  owner: boolean;
  // URL がこのタブの会話を指しているか（フォーカスのある会話）。Esc での停止は、この会話だけが受ける
  focused: boolean;
  // セッションの名前。入力欄の「（名前）へ送る」に出す。一覧にまだ無ければ null
  name: string | null;
};

export const SessionTabContext = createContext<SessionTab | null>(null);

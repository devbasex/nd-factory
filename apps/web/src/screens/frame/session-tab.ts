import { createContext } from "react";

// チャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）の中で、会話の部品が読む値。
// パネルの配置で描く幅（1024 px 以上）のチャットのタブだけで渡し、ほかの幅と URL の会話の部品では null（URL の会話を 1 つだけ描く）

export type SessionTab = {
  // 最後にフォーカスのあった会話か。最後に開いた会話の記録・進捗を初めから開くこと・Esc での停止は、この会話だけが使う
  owner: boolean;
  // セッションの名前。入力欄の「（名前）へ送る」に出す。一覧にまだ無ければ null
  name: string | null;
};

export const SessionTabContext = createContext<SessionTab | null>(null);

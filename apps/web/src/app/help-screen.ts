import { createContext, lazy } from "react";

// ヘルプの文書の本文は 1 つの塊で、ヘルプを開いたときだけ読む
export const HelpScreen = lazy(async () => ({ default: (await import("../screens/help/help.tsx")).HelpScreen }));

// 1 つずつ出す幅で、ヘルプを閉じて開く前のページへ戻る口。パネルの配置で描く幅では、タブの「×」で閉じるので null
export const HelpCloseContext = createContext<(() => void) | null>(null);

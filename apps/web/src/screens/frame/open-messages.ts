import { useOpenEntry } from "./open-entry.ts";

/** システムメッセージの履歴を開く操作。どの入口（トーストの「ほか N 件」・下端の帯・検索・コマンド）もこれを使う。トグルが Off なら null で、入口を出さない */
export const useOpenMessages = (): (() => void) | null => useOpenEntry("messages");

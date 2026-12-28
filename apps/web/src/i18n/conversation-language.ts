import type { ConversationLanguage } from "@nd-factory/contracts/values";
import { createContext, useContext } from "react";
import { useI18n } from "./context.ts";

// 利用者の対話の言語（users-and-teams.md の「対話の言語」）。音声入力の認識の言語に使う。
// 起動が読んだアカウントの設定と、設定で保存した値を App が渡す。読めていなければ表示の言語を使う（対話の言語と同じ決まり）

export const ConversationLanguageContext = createContext<ConversationLanguage | null>(null);

export function useConversationLanguage(): ConversationLanguage {
  const chosen = useContext(ConversationLanguageContext);
  const { locale } = useI18n();
  return chosen ?? locale;
}

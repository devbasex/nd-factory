import { readFile } from "node:fs/promises";
import { conversationLanguage, type ConversationLanguage } from "@nd-factory/contracts/values";
import { z } from "zod";

// セッションのコンテナの会話に、利用者が nd-factory のフロントで選んだ対話の言語を伝える（docs/nd-factory/detail/session-claude.md の「対話の言語」）。
// 言語は API が始める指示（start）に載せ、nd ランタイムが始めるたびに root でコンテナへ置く（session-manager/preparation.ts）。
// session.sh の `claude` の手順は、人と話す会話の起動に、これを Claude Code の language 設定（--settings）として渡す。
// hook は、会話の始まり（開始・再開・中継の切り替え）に「（言語）で応答してください」を会話の文脈として渡す

/** 対話の言語を置くファイル。プロジェクトの設定の写しと同じく、コンテナの中の利用者は書き換えられない */
export const SESSION_LANGUAGE_FILE = "/opt/nd-session/language.json";

/** 置くファイルの形。`claude` は Claude Code の language 設定に渡す英語の名前、`label` は会話へ送る文に入れる日本語の名前 */
const sessionLanguage = z.strictObject({ language: conversationLanguage, claude: z.string().min(1), label: z.string().min(1) });
export type SessionLanguage = z.infer<typeof sessionLanguage>;

const nameIn = (locale: string, language: ConversationLanguage): string => new Intl.DisplayNames([locale], { type: "language", fallback: "code" }).of(language) ?? language;

/** 置くファイルの中身。言語が無ければ空（置いたものを消す） */
export function sessionLanguageText(language: ConversationLanguage | undefined): string {
  if (language === undefined) return "";
  const file: SessionLanguage = { language, claude: nameIn("en", language), label: nameIn("ja", language) };
  return JSON.stringify(file);
}

/** 置いたファイルを読む。無い・読めない・形が違えば null（開発コンテナと、言語を渡さない前の版の API） */
export async function readSessionLanguage(path: string = SESSION_LANGUAGE_FILE): Promise<SessionLanguage | null> {
  try {
    return sessionLanguage.safeParse(JSON.parse(await readFile(path, "utf8"))).data ?? null;
  } catch {
    return null;
  }
}

/** 会話の始まりに送る文 */
export const languageContext = ({ label }: SessionLanguage): string => `nd-factory: 利用者が nd-factory のフロントで選んだ対話の言語は${label}である。${label}で応答してください。`;

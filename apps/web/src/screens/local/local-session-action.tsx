import type { ScreenIo } from "../../app/operations.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { AskDialog } from "../shared/settings-parts.tsx";
import type { LocalClient, TalkRead } from "./local-session-types.ts";

// 会話への書き込みの入口と、送ってよいかを決められないときに聞くダイアログ。
// 片方だけでは、押しても何も起きない（#687）ので、同じファイルに置く

/** 問いへの答えと会話の文。どのカードと欄からの操作も、フロントに 1 つの書き込みの入口を通す */
export function useTalkAction(client: LocalClient, io: ScreenIo, read: TalkRead, returnTo: string): SettingsAction {
  return useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload: () => void read.readInputs().catch(() => {}) });
}

/** 会話への書き込みを、送る前に人へ聞くダイアログ */
export function TalkActionDialog({ action }: { action: SettingsAction }) {
  return <AskDialog action={action} />;
}

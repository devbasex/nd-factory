import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isErrno } from "./state.ts";

// 動いているセッションのコンテナの hook に、フィーチャートグルの今の値を伝える（docs/nd-factory/mission-setting-plans.md の「口の案内と、秘密を書くのを止める hook」）。
// nd ランタイムがハートビートの応答のたびに見て、変わったときだけ root で置く（session-manager/placed-lists.ts）ので、始めた後の切り替えも効く

/** トグルの値を置くファイル。コンテナの中の利用者は書き換えられない */
export const SESSION_FEATURES_FILE = "/opt/nd-session/features.json";

const sessionFeatures = z.strictObject({ session_settings: z.literal(true) });

/** 置くファイルの中身。Off なら空（置いたものを消す） */
export const sessionFeaturesText = (isOn: boolean): string => (isOn ? JSON.stringify({ session_settings: true } satisfies z.infer<typeof sessionFeatures>) : "");

/** トグル session_settings が On か。ファイルが無ければ Off。読めない・形が違えば投げ、呼ぶ側（hook.ts）が何も止めずに通す */
export async function hasSessionSettings(path: string): Promise<boolean> {
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  });
  return text !== null && sessionFeatures.parse(JSON.parse(text)).session_settings;
}

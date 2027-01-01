import { readFile } from "node:fs/promises";
import { z } from "zod";

// 動いているセッションのコンテナの hook に、フィーチャートグルの今の値を伝える（docs/nd-factory/mission-setting-plans.md の「口の案内と、秘密を書くのを止める hook」）。
// nd ランタイムがハートビートの応答のたびに見て、変わったときだけ root で置く（session-manager/placed-lists.ts）ので、始めた後の切り替えも効く

/** トグルの値を置くファイル。コンテナの中の利用者は書き換えられない */
export const SESSION_FEATURES_FILE = "/opt/nd-session/features.json";

const sessionFeatures = z.strictObject({ session_settings: z.literal(true) });

/** 置くファイルの中身。Off なら空（置いたものを消す） */
export const sessionFeaturesText = (isOn: boolean): string => (isOn ? JSON.stringify({ session_settings: true } satisfies z.infer<typeof sessionFeatures>) : "");

/** トグル session_settings が On か。無い・読めない・形が違えば Off */
export async function hasSessionSettings(path: string): Promise<boolean> {
  try {
    return sessionFeatures.safeParse(JSON.parse(await readFile(path, "utf8"))).success;
  } catch {
    return false;
  }
}

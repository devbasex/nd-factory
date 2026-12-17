import { z } from "zod";
import type { SigningKeySlot } from "./ports.ts";

// 署名の鍵の枠の環境変数（[{ slot, key_arn }] の JSON）の形。アプリのスタックが書き、使う側の設定の読み取りが使う。
// 枠は 1〜2 個で、名前を重ねない（設定のファイルの signing_keys と同じ）

const text = z.string().min(1);

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export const signingKeysEnv = z
  .string()
  .transform(parseJson)
  .pipe(
    z
      .array(z.object({ slot: text, key_arn: text }))
      .min(1)
      .max(2)
      .refine((keys) => new Set(keys.map((key) => key.slot)).size === keys.length),
  )
  .transform((keys): SigningKeySlot[] => keys.map((key) => ({ slot: key.slot, keyArn: key.key_arn })));

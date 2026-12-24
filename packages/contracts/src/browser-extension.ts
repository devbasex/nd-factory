import { z } from "zod";
import { authPublicKey } from "./rows/local/ndf-auths.ts";

// フロントのページと、手元の Chrome の拡張機能のやり取りの形（docs/nd-factory/local-browser.md の「公開鍵のやり取り」）。
// どちらも window.postMessage で、ページが自分の窓へ送る。答えるのは、利用者が拡張機能に足したオリジンのページにだけである

/** ページから拡張機能へ: 公開鍵を求める */
export type ExtensionRequest = { type: "nd-extension:public-key-request" };

/** 拡張機能からページへ: 拡張機能の公開鍵。登録の `local_browsers.create` にそのまま渡せる */
export const extensionAnswer = z.strictObject({ type: z.literal("nd-extension:public-key"), public_key: authPublicKey });
export type ExtensionAnswer = z.infer<typeof extensionAnswer>;

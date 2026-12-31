import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { UNBUILT } from "./refusal.ts";

// 認証アプリの確かめ役（docs/nd-factory/mfa.md の「コードの確かめ方」）。手段の種類によらない処理は、この口だけを呼ぶ。
// キーの暗号化とコードの確かめは #3714 が作る。それまでは、どれも断る

/** 断るときの答え。続けての失敗を数える書き込みも、output の writes に入れて返す */
type Refused = { readonly ok: false; readonly output: HandlerOutput };

type TotpVerifier = {
  /** 新しいキーを作る。暗号文は問いの行に置き、otpauthUri は 1 回だけ返す */
  issue(ctx: HandlerContext): Promise<{ readonly ok: true; readonly secretCiphertext: string; readonly otpauthUri: string } | Refused>;
  /** 登録の途中のキーのコードを確かめる。lastStep は、受けたコードの時刻の番号 */
  checkNew(ctx: HandlerContext, secretCiphertext: string, code: string): Promise<{ readonly ok: true; readonly lastStep: number } | Refused>;
  /** 登録済みの認証アプリのコードを確かめる。writes は、同じコードを 2 回受けないための書き込み。手段の行は op が update の件で書く。最後に使った日時と、失敗の数の戻しは呼び手が足す */
  checkRegistered(ctx: HandlerContext, code: string): Promise<{ readonly ok: true; readonly methodId: Id<"mfa">; readonly writes: readonly TransactItem[] } | Refused>;
};

const refuse = async (): Promise<Refused> => ({ ok: false, output: UNBUILT });

export const totpVerifier: TotpVerifier = { issue: refuse, checkNew: refuse, checkRegistered: refuse };

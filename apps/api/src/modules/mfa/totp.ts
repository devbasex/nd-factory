import { mfaContextOf, mfaMethodKey, type MfaChange, type MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, parseId } from "@nd-factory/core/ids";
import { Secret, TOTP } from "otpauth";
import type { Loaded } from "../projects/rows.ts";
import type { DirectCipher } from "../secrets/encrypt.ts";
import { answerRefused, recorded, reported, withChange } from "./events.ts";
import { methodsOf, summaryWrite } from "./method-rows.ts";
import { codeLocked } from "./refusal.ts";
import { signInOf } from "./sign-in-rows.ts";

// 認証アプリの確かめ役（docs/nd-factory/mfa.md の「コードの確かめ方」）。キーの発行とコードの照らしは部品 otpauth に任せる。
// 手段の種類によらない処理は、この口だけを呼ぶ

/** 断るときの答え。続けての失敗を数える書き込みも、output の writes に入れて返す */
type Refused = { readonly ok: false; readonly output: HandlerOutput };
/** 呼び手が確かめの前に読んだ、まとめの行。通ったときに呼び手が書く版と、止めているかを見た版を同じにする */
type Summary = Loaded<MfaSummaryRow> | null;
type NewKey = { readonly methodId: Id<"mfa">; readonly secretCiphertext: string; readonly code: string };

export type TotpVerifier = {
  /** 新しいキーを作る。暗号文は問いの行に置き、otpauthUri は 1 回だけ返す */
  issue(ctx: HandlerContext, methodId: Id<"mfa">): Promise<{ readonly secretCiphertext: string; readonly otpauthUri: string }>;
  /** 登録の途中のキーのコードを確かめる。lastStep は、受けたコードの時刻の番号 */
  checkNew(ctx: HandlerContext, summary: Summary, key: NewKey): Promise<{ readonly ok: true; readonly lastStep: number } | Refused>;
  /** 登録済みの認証アプリのコードを確かめる。writes は、同じコードを 2 回受けないための書き込み。手段の行は op が update の件で書く。最後に使った日時と、失敗の数の戻しは呼び手が足す */
  checkRegistered(ctx: HandlerContext, summary: Summary, code: string): Promise<{ readonly ok: true; readonly methodId: Id<"mfa">; readonly writes: readonly TransactItem[] } | Refused>;
};

const ISSUER = "nd-factory";
const STEP_MS = 30_000;
// 今の 30 秒の前後に受ける数
const STEP_WINDOW = 1;

const FAILURES_PER_LOCK = 5;
const FIRST_LOCK_MS = 900_000; // 15 分
const NEXT_LOCK_MS = 86_400_000; // 24 時間
// ここに達すると、パスキーか控えのコードで通って数え直すまで受けない
const MAX_FAILURES = 100;

/**
 * 認証アプリの手段の ID。登録の問いと同じ UUID にする。
 * キーは手段の ID を文脈に入れて暗号化するので、ID は登録が済む前の、キーを発行するときに決まっている必要がある
 */
export function totpMethodIdOf(challengeId: string): Id<"mfa"> {
  const id = parseId("mfa", challengeId.replace(/^mfc_/, "mfa_"));
  if (id === null) throw new Error("登録の問いの ID の形が違う");
  return id;
}

/** コードを止めているときの断り。止めていなければ null */
function lockedNow(ctx: HandlerContext, summary: Summary): Refused | null {
  if (summary === null) return null;
  const { failed_codes, codes_locked_until: until } = summary.row;
  if (failed_codes >= MAX_FAILURES) return { ok: false, output: { result: codeLocked(null), writes: [] } };
  if (until === null || Date.parse(until) <= ctx.clock.epochMs()) return null;
  return { ok: false, output: { result: codeLocked(until), writes: [] } };
}

/** 失敗を 1 つ数えて断る。5 回ごとに止める */
function countFailure(ctx: HandlerContext, summary: Summary): Refused {
  const { userId } = signInOf(ctx);
  const failed_codes = (summary?.row.failed_codes ?? 0) + 1;
  const count = (change: Partial<MfaSummaryRow>) => summaryWrite(userId, summary, { failed_codes, ...change }, "rebuild");
  if (failed_codes % FAILURES_PER_LOCK !== 0) return { ok: false, output: answerRefused([count({ codes_locked_until: null })]) };
  const isFirst = failed_codes === FAILURES_PER_LOCK;
  const until = failed_codes >= MAX_FAILURES ? null : new Date(ctx.clock.epochMs() + (isFirst ? FIRST_LOCK_MS : NEXT_LOCK_MS)).toISOString();
  const locked = (change: Partial<MfaSummaryRow>): HandlerOutput => ({ result: codeLocked(until), writes: [count({ codes_locked_until: until, ...change })] });
  // 本人に知らせるのは、24 時間以上止めたときだけ
  if (isFirst) return { ok: false, output: recorded({ event: "codes_locked" }, locked({})) };
  const change: MfaChange = { kind: "codes_locked", locked_until: until };
  return { ok: false, output: reported(ctx, { event: "codes_locked" }, change, locked(withChange(ctx, summary, change))) };
}

export function createTotpVerifier({ webOrigin, cipher }: { readonly webOrigin: string; readonly cipher: DirectCipher }): TotpVerifier {
  const contextOf = (ctx: HandlerContext, methodId: Id<"mfa">) => mfaContextOf({ user_id: signInOf(ctx).userId, method_id: methodId });

  /** コードに合った時刻の番号。合わなければ null */
  async function stepOf(ctx: HandlerContext, { methodId, secretCiphertext, code }: NewKey): Promise<number | null> {
    const secret = Secret.fromBase32(await cipher.decrypt(Buffer.from(secretCiphertext, "base64"), contextOf(ctx, methodId)));
    const timestamp = ctx.clock.epochMs();
    const delta = new TOTP({ secret }).validate({ token: code, timestamp, window: STEP_WINDOW });
    return delta === null ? null : Math.floor(timestamp / STEP_MS) + delta;
  }

  return {
    async issue(ctx, methodId) {
      const secret = new Secret();
      const ciphertext = await cipher.encrypt(Buffer.from(secret.base32), contextOf(ctx, methodId));
      // アプリの一覧で、どの nd-factory のものかを見分けられるように、フロントのホスト名を添える
      const otpauthUri = new TOTP({ issuer: ISSUER, label: new URL(webOrigin).host, secret }).toString();
      return { secretCiphertext: Buffer.from(ciphertext).toString("base64"), otpauthUri };
    },

    async checkNew(ctx, summary, key) {
      const locked = lockedNow(ctx, summary);
      if (locked !== null) return locked;
      const step = await stepOf(ctx, key);
      return step === null ? countFailure(ctx, summary) : { ok: true, lastStep: step };
    },

    async checkRegistered(ctx, summary, code) {
      const locked = lockedNow(ctx, summary);
      if (locked !== null) return locked;
      const { userId } = signInOf(ctx);
      for (const { row } of await methodsOf(ctx.db, userId)) {
        const { credential } = row;
        if (credential.kind !== "totp") continue;
        const methodId = row.method_id as Id<"mfa">;
        const step = await stepOf(ctx, { methodId, secretCiphertext: credential.secret_ciphertext, code });
        if (step === null || step <= credential.last_step) continue;
        const write: TransactItem = {
          table: "users",
          op: "update",
          key: mfaMethodKey(row),
          update: [
            { kind: "set", path: "credential.last_step", value: step },
            { kind: "increment", path: "version", by: 1 },
          ],
          // 同じコードが先に通ったか手段が消えていれば、読み直して断る
          condition: cond.eq("credential.last_step", credential.last_step),
          onConflict: "rebuild",
        };
        return { ok: true, methodId, writes: [write] };
      }
      return countFailure(ctx, summary);
    },
  };
}

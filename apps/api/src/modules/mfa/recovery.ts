import type { ItemOf } from "@nd-factory/contracts/operation";
import type { Operation } from "@nd-factory/contracts/operations";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { MFA_RECOVERY_CODES, mfaRecoveryCodec, mfaRecoveryKey, type MfaChange, type MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import { MFA_RECOVERY_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { StepUpPorts } from "@nd-factory/core/step-up";
import { Secret } from "otpauth";
import { ANY, sha256Hex } from "../machines/machine-form.ts";
import { load, type Loaded } from "../projects/rows.ts";
import { answerRefused, reported, withChange } from "./events.ts";
import { summaryOf, summaryWrite } from "./method-rows.ts";
import { refused } from "./refusal.ts";
import { signInOf, signInRef } from "./sign-in-rows.ts";

// 控えのコードと、登録し直しの途中（docs/nd-factory/mfa.md の「手段をすべて失ったとき」）。
// コードで開くのは登録し直しの途中だけで、確認済みにはしない。新しい手段の登録は methods.ts が持つ

type RecoverItem = ItemOf<Extract<Operation, { name: "mfa_recoveries.create" }>>;

const USED: MfaChange = { kind: "recovery_code_used" };
const RECREATED: MfaChange = { kind: "recovery_codes_created" };

const CODE_BYTES = 10; // 80 ビット。base32 で 16 文字になる

/** 新しい控えのコードの組。codes は本人に 1 回だけ返し、行には hashes だけを書く。80 ビットの乱数は当て推量で戻せないので、要約に塩を足さない */
export function newRecoveryCodes(): { readonly codes: readonly string[]; readonly hashes: string[] } {
  const codes = Array.from({ length: MFA_RECOVERY_CODES }, () => new Secret({ size: CODE_BYTES }).base32);
  return { codes, hashes: codes.map(sha256Hex) };
}

/** 今のサインインを、登録し直しの途中にする件。前の途中が残っていても、始め直す */
function recoveryWrite(ctx: HandlerContext, recovery_code_hashes: string[], expiresAtMs: number): TransactItem {
  const me = signInOf(ctx);
  const item = rowToCreate(mfaRecoveryCodec, { ...signInRef(me), user_id: me.userId, started_at: ctx.clock.iso(), recovery_code_hashes, expire_at: expireAtSeconds(expiresAtMs) });
  return { ...putIfAbsent({ table: "users", item, onConflict: "fail" }), condition: ANY };
}

/** 今のサインインが、登録し直しの途中か。始めた後に控えのコードが新しい組に替わっていれば、途中とみなさない */
export async function isRecovering(ctx: HandlerContext, summary: Loaded<MfaSummaryRow> | null): Promise<boolean> {
  const me = signInOf(ctx);
  const row = (await load(ctx.db, mfaRecoveryCodec, mfaRecoveryKey(signInRef(me)), "users"))?.row;
  if (row === undefined || summary === null || row.user_id !== me.userId) return false;
  if (ctx.clock.epochMs() - Date.parse(row.started_at) >= MFA_RECOVERY_LIFETIME_MS) return false;
  return summary.row.recovery_code_hashes.every((hash) => row.recovery_code_hashes.includes(hash));
}

export function createRecoveryHandlers({ stepUp }: { readonly stepUp: Pick<StepUpPorts, "isBrowserConnected" | "confirmationOf"> }) {
  /** 控えのコードを 1 つ使う。認証アプリのコードを止めている間も受け、通れば失敗を数え直す */
  const recover: Handler = async (raw, ctx) => {
    const { code } = raw as RecoverItem;
    const me = signInOf(ctx);
    // つながっている間は手段を登録できないので、コードを減らす前に断る
    if (await stepUp.isBrowserConnected(me)) return refused("browser_connected");
    const summary = await summaryOf(ctx.db, me.userId);
    const used = sha256Hex(code);
    const hashes = summary?.row.recovery_code_hashes ?? [];
    if (!hashes.includes(used)) return answerRefused();
    const left = hashes.filter((hash) => hash !== used);
    const expiresAtMs = ctx.clock.epochMs() + MFA_RECOVERY_LIFETIME_MS;
    return reported(
      ctx,
      { event: "recovery_code_used" },
      USED,
      {
        result: { ok: true, item: { expires_at: new Date(expiresAtMs).toISOString() } },
        writes: [
          // 同じコードが先に通っていれば、読み直して断る
          summaryWrite(me.userId, summary, { recovery_code_hashes: left, failed_codes: 0, codes_locked_until: null, ...withChange(ctx, summary, USED) }, "rebuild"),
          recoveryWrite(ctx, left, expiresAtMs),
        ],
      },
    );
  };

  /** 控えのコードを作り直す。追加認証は、印 stepUp の判定が済ませている */
  const recreate: Handler = async (_item, ctx) => {
    const me = signInOf(ctx);
    const summary = await summaryOf(ctx.db, me.userId);
    // 判定の後に、ほかのブラウザーが登録し直していれば、確認済みは効かない。まとめの行の後に見るので、この後に変われば書き込みが外れて見直す
    if ((await stepUp.confirmationOf(me)) === null) return refused("step_up_required");
    const { codes, hashes } = newRecoveryCodes();
    return reported(
      ctx,
      { event: "recovery_codes_created" },
      RECREATED,
      {
        result: { ok: true, item: { recovery_codes: codes } },
        writes: [summaryWrite(me.userId, summary, { recovery_code_hashes: hashes, ...withChange(ctx, summary, RECREATED) }, "rebuild")],
      },
    );
  };

  return { recover, recreate };
}

import type { ItemOf } from "@nd-factory/contracts/operation";
import type { Operation } from "@nd-factory/contracts/operations";
import { mfaMethodKey, type MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { cond, type TransactItem, type UpdateAction } from "@nd-factory/core/conditional-write";
import type { Handler } from "@nd-factory/core/dispatch";
import type { StepUpPorts } from "@nd-factory/core/step-up";
import { recorded } from "./events.ts";
import { summaryOf, summaryWrite } from "./method-rows.ts";
import type { Passkeys } from "./passkeys.ts";
import type { Phone } from "./phone.ts";
import { refusal, refused } from "./refusal.ts";
import { confirmationWrite, signInOf } from "./sign-in-rows.ts";
import type { TotpVerifier } from "./totp.ts";

// 追加認証（docs/nd-factory/mfa.md の「API」の mfa_confirmations.create）。答えの確かめは手段の種類ごとの確かめ役に任せ、確認済みにする処理は種類によらない

type ConfirmItem = ItemOf<Extract<Operation, { name: "mfa_confirmations.create" }>>;

/** 使った日時を手段の行に書く。確かめ役が同じ行を書き換えていれば、1 つのトランザクションで同じ行は 2 回指せないので、その件に足す */
function withLastUsed(writes: readonly TransactItem[], key: ReturnType<typeof mfaMethodKey>, at: string): TransactItem[] {
  const used: UpdateAction = { kind: "set", path: "last_used_at", value: at };
  const isMethod = (write: TransactItem) => write.key.sk === key.sk && write.op === "update";
  if (writes.some(isMethod)) return writes.map((write) => (isMethod(write) ? { ...write, update: [...(write.update ?? []), used] } : write));
  return [...writes, { table: "users", op: "update", key, update: [used, { kind: "increment", path: "version", by: 1 }], condition: cond.exists("pk"), onConflict: "state_mismatch" }];
}

/** 続けての失敗を数え直したまとめの行。コードと、スマートフォンで確かめる依頼の両方を 0 に戻す */
const withoutFailures = ({ phone }: Partial<MfaSummaryRow>): Partial<MfaSummaryRow> => ({
  failed_codes: 0,
  codes_locked_until: null,
  ...(phone === undefined ? {} : { phone: { ...phone, failed_requests: 0, locked_until: null } }),
});

export function createConfirmHandler({ stepUp, passkeys, totp, phone }: { readonly stepUp: Pick<StepUpPorts, "isBrowserConnected">; readonly passkeys: Passkeys; readonly totp: TotpVerifier; readonly phone: Pick<Phone, "redeem"> }): Handler {
  return async (raw, ctx) => {
    const item = raw as ConfirmItem;
    const me = signInOf(ctx);
    if (await stepUp.isBrowserConnected(me)) return refused("browser_connected");
    const summary = await summaryOf(ctx.db, me.userId);
    const check = async () => {
      if (item.kind === "totp") return totp.checkRegistered(ctx, summary, item.code);
      return item.kind === "phone" ? phone.redeem(ctx, summary, item.request_id) : passkeys.checkRegistered(ctx, item);
    };
    const checked = await check();
    if (!checked.ok) return checked.output;

    const { methodId } = checked;
    const used = withLastUsed(checked.writes, mfaMethodKey({ user_id: me.userId, method_id: methodId }), ctx.clock.iso());
    const hasFailures = summary !== null && (summary.row.failed_codes > 0 || summary.row.codes_locked_until !== null || (summary.row.phone?.failed_requests ?? 0) > 0);
    return recorded(
      { event: "confirmed", kind: item.kind, method_id: methodId },
      {
        result: { ok: true, item: { confirmed_until: new Date(ctx.clock.epochMs() + STEP_UP_LIFETIME_MS).toISOString() } },
        writes: [
          ...used,
          // どの手段でも、通れば失敗を数え直す。コードとスマートフォンで通すときは、失敗が無くても書く。
          // 並べて送ったコードのどれかが先に外れるか、ほかの依頼に替われば、読んだ版が変わって書けず、見直してから確かめ直す
          ...(hasFailures || item.kind !== "passkey" ? [summaryWrite(me.userId, summary, withoutFailures(summary?.row ?? {}), "rebuild")] : []),
          await confirmationWrite(ctx, methodId),
        ],
        // 同じ答えが同時に 2 つ届いたか、手段がその間に消えた
        conflicts: used.map(() => refusal("code_invalid")),
      },
    );
  };
}

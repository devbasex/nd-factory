import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { mfaConfirmationCodec, mfaConfirmationKey, type MfaConfirmationRow, mfaMethodKey, mfaSummaryCodec, mfaSummaryKey } from "@nd-factory/contracts/rows/mfa";
import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import type { Clock } from "@nd-factory/core/clock";
import { cond, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import type { StepUpPorts } from "@nd-factory/core/step-up";
import { load } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { signInRef } from "./sign-in-rows.ts";

// 追加認証の判定が読む行（docs/nd-factory/mfa.md の「保存する行」）。どれも強い整合で読み、読めなければ投げる

type StepUpDeps = Pick<StepUpPorts, "isBrowserConnected"> & { readonly flags: Pick<FeatureFlags, "isOn">; readonly db: Db; readonly clock: Clock; readonly log?: Logger };

/** 2 時間を今から数え直す件。行と、確かめに使った手段が、どちらもまだあることを条件にする */
function extendWrites(row: MfaConfirmationRow, method: RowKey, clock: Clock): TransactItem[] {
  const at = clock.iso();
  return [
    {
      table: "users",
      op: "update",
      key: mfaConfirmationKey(row),
      update: [
        { kind: "set", path: "last_critical_at", value: at },
        { kind: "set", path: "expire_at", value: expireAtSeconds(Date.parse(at) + STEP_UP_LIFETIME_MS) },
        { kind: "increment", path: "version", by: 1 },
      ],
      // 版は照らさない。並んだ 2 つの重要な操作は、どちらも通す
      condition: cond.and(cond.exists("pk"), cond.eq("incarnation", row.incarnation)),
      onConflict: "state_mismatch",
    },
    { table: "users", op: "check", key: method, condition: cond.exists("pk"), onConflict: "state_mismatch" },
  ];
}

export function createStepUpPorts({ flags, db, clock, log, isBrowserConnected }: StepUpDeps): StepUpPorts {
  return {
    clock,
    isOn: (userId) => flags.isOn("mfa", userId),
    isBrowserConnected,
    async confirmationOf(principal) {
      const read = await load(db, mfaConfirmationCodec, mfaConfirmationKey(signInRef(principal)), "users");
      // ログインを別の利用者へ移した後は、前の利用者の確認済みを使わない
      if (read === null || read.row.user_id !== principal.userId) return null;
      const { row } = read;
      const method = mfaMethodKey(row);
      if ((await db.get("users", method, true)) === null) return null;
      return { lastCriticalAtMs: Date.parse(row.last_critical_at), extend: async () => (await writeAtomically(db, extendWrites(row, method, clock), log)).ok };
    },
    async hasMethod(userId) {
      const read = await load(db, mfaSummaryCodec, mfaSummaryKey({ user_id: userId }), "users");
      return read !== null && read.row.method_count > 0;
    },
  };
}

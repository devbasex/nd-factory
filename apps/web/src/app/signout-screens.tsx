import { createContext, useContext, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import type { UnlinkCurrent } from "../screens/me.tsx";
import { SigninScreen } from "../screens/signin.tsx";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { runUnlinkCurrent, type SignoutNotice, type SignoutPort, type SignoutUi } from "./signout.ts";
import type { ReadyState } from "./app-deps.ts";

// 手順の進みの表示。leaving はサインアウトの段を打ち始めた（利用者のデータをフロントから外す）
export type SignoutView = {
  message: MessageKey | null;
  retry: (() => Promise<void>) | null;
  leaving: boolean;
  notices: readonly SignoutNotice[] | null;
  kept: readonly MessageKey[] | null;
};

export const IDLE: SignoutView = { message: null, retry: null, leaving: false, notices: null, kept: null };

// 手順の進みと完了を、フロントの表示へつなぐ
export function signoutUiOf(set: (update: (view: SignoutView) => SignoutView) => void, reload: () => void): SignoutUi {
  return {
    show: (message) => set((v) => ({ ...v, message, retry: null, leaving: v.leaving || message === "signout.running" })),
    stuck: (retry) => set((v) => ({ ...v, retry })),
    completed: (notices) => set(() => ({ ...IDLE, notices })),
    // ほかのタブが先に進めた。読み直して端末の今の状態（フラグ・キャッシュ）に従う
    superseded: reload,
  };
}

/** R14 の今のログインの連携の解除の入口。サインインのまま止まったら、手順の途中に出した文を消す */
export function unlinkCurrentOf(port: SignoutPort, ui: SignoutUi, clear: () => void, clock: Clock): UnlinkCurrent {
  return async (login) => {
    const item = { idp: login.idp, subject: login.subject, bound_auth_time: login.bound_auth_time, idempotency_key: newIdempotencyKey(clock) };
    const result = await runUnlinkCurrent({ ...port, confirmedDiscards: [], ...ui }, item);
    if (result.kind === "kept" || result.kind === "unavailable") clear();
    return result;
  };
}

export type SignoutEntry = { begin: (discards: string[]) => void; discardable: () => Promise<string[]>; unlinkCurrent: UnlinkCurrent };

export const SignoutContext = createContext<SignoutEntry | null>(null);

/** 退会した後の手順。サインアウトの手順で端末のデータを消してサインインのページへ移る。送っていない操作は消えた利用者のものなので捨てる */
export function useLeave(): (() => void) | undefined {
  const entry = useContext(SignoutContext);
  return entry === null ? undefined : () => entry.begin([]);
}

// R14 のサインアウト。送っていない操作が無ければすぐサインアウトする。あれば、サインアウトで破棄され戻せないので、
// 確認のダイアログにその数を出す（fewer-actions.md の「確認の一覧」31）
export function SignoutAction({ entry, online }: { entry: SignoutEntry; online: boolean }) {
  const { t } = useI18n();
  const [discards, setDiscards] = useState<string[] | null>(null);
  const open = () => void entry.discardable().then((found) => (found.length === 0 ? entry.begin([]) : setDiscards(found)), () => entry.begin([]));
  return (
    <section data-part="signout">
      <Button needsConnection={!online} onClick={open}>
        {t("signout.action")}
      </Button>
      <ConfirmDialog
        reason="lost"
        open={discards !== null}
        title={t("signout.confirmTitle")}
        body={t("signout.confirmBody", { count: discards?.length ?? 0 })}
        confirmLabel={t("signout.action")}
        onConfirm={() => {
          if (discards !== null) entry.begin(discards);
          setDiscards(null);
        }}
        onClose={() => setDiscards(null)}
      />
    </section>
  );
}

export function SignoutStatus({ view, reload }: { view: SignoutView; reload: () => void }) {
  const { t } = useI18n();
  const { retry } = view;
  return (
    <section data-state="signing_out" role="status">
      <p>{t(view.message ?? "signout.running")}</p>
      {retry !== null ? <Button onClick={() => void retry()}>{t("common.retry")}</Button> : null}
      {retry === null && view.message === "signout.failed" ? <Button onClick={reload}>{t("common.retry")}</Button> : null}
    </section>
  );
}

// サインアウトを終えた後のサインインのページ。完了の告知と、IdP の側のサインアウトの案内を出す
export function SignedOut({ notices, idps, onSignin, online }: { notices: readonly SignoutNotice[]; idps: ReadyState["idps"]; onSignin: (idp: ReadyState["idps"][number]) => void; online: boolean }) {
  const { t } = useI18n();
  return (
    <SigninScreen idps={idps} offline={!online} onSignin={onSignin}>
      {notices.map((n) => (
        <p key={n.key} role="alert" data-part="signout-notice">
          {t(n.key, n.reason === undefined ? {} : { reason: t(n.reason) })}
        </p>
      ))}
      <p className="nd-note">{t("signout.idpHint")}</p>
    </SigninScreen>
  );
}

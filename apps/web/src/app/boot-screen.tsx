import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { matchPath } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { createClock } from "@nd-factory/core/clock";
import { routePath } from "../routes/route-table.ts";
import { FirstSigninScreen } from "../screens/signin.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import type { BootState } from "./boot.ts";
import { runSignout } from "./signout.ts";
import type { AppDeps } from "./app-deps.ts";
import { Ready } from "./ready.tsx";
import { HELP_ONLY, SignedOutHelp } from "./signed-out-help.tsx";
import { Signin } from "./signin-page.tsx";
import { IDLE, SignedOut, SignoutContext, type SignoutEntry, SignoutStatus, signoutUiOf, type SignoutView, unlinkCurrentOf } from "./signout-screens.tsx";
import { useOnline } from "./use-online.ts";

// 初めて見るログインの案内（#720）。選んだ後に起動が返した次の状態へ移る
function FirstSignin({ deps, state, online }: { deps: AppDeps; state: Extract<BootState, { kind: "first_signin" }>; online: boolean }) {
  const [next, setNext] = useState<BootState | null>(null);
  const [busy, setBusy] = useState(false);
  if (next !== null) return <Content deps={deps} state={next} />;
  const choose = (pick: () => Promise<BootState>) => {
    setBusy(true);
    void pick().then(setNext, deps.reload);
  };
  return <FirstSigninScreen offline={!online} busy={busy} onStart={() => choose(state.start)} onBack={() => choose(state.back)} />;
}

// サインアウトを進める部品。サインアウトの途中か、使える状態のときだけある
function signoutPortOf(state: BootState) {
  return state.kind === "signing_out" ? state.port : state.kind === "ready" ? state.signout : undefined;
}

export function Content({ deps, state }: { deps: AppDeps; state: BootState }) {
  const online = useOnline(deps.connectivity);
  const { t } = useI18n();
  const [view, setView] = useState<SignoutView>(IDLE);
  const [ended, setEnded] = useState(false);
  const started = useRef(false);
  const ui = useMemo(() => signoutUiOf(setView, deps.reload), [deps.reload]);
  const port = signoutPortOf(state);
  const begin = useCallback(
    (discards: string[]) => {
      if (port === undefined || started.current) return;
      started.current = true;
      void runSignout({ ...port, confirmedDiscards: discards, ...ui }).then((result) => {
        if (result?.kind === "kept") setView({ ...IDLE, kept: result.messages });
      });
    },
    [port, ui],
  );
  // 起動のときの再開と、専用の戻り先（/signed-out）
  useEffect(() => {
    if (state.kind === "signing_out") begin([]);
  }, [state.kind, begin]);
  useEffect(() => deps.signedOut?.watch(() => setEnded(true)), [deps.signedOut]);
  const entry = useMemo(
    (): SignoutEntry | null =>
      port === undefined
        ? null
        : { begin, discardable: port.discardable, unlinkCurrent: unlinkCurrentOf(port, ui, () => setView((v) => (v.leaving ? v : IDLE)), deps.clock ?? createClock()) },
    [port, begin, ui, deps.clock],
  );

  if (view.notices !== null && (state.kind === "signing_out" || state.kind === "ready")) {
    const onSignin = state.kind === "signing_out" ? state.signin : state.relogin;
    return <SignedOut notices={view.notices} idps={state.idps} onSignin={(idp) => void onSignin(idp)} online={online} />;
  }
  if (view.kept !== null) {
    return (
      <section data-state="unlink_kept">
        {view.kept.map((key) => (
          <p key={key} role="status">
            {t(key)}
          </p>
        ))}
        <Button onClick={deps.reload}>{t("signout.continue")}</Button>
      </section>
    );
  }
  if (view.leaving || state.kind === "signing_out") return <SignoutStatus view={view} reload={deps.reload} />;
  // ほかのタブがサインアウトを始めた。利用者のデータをフロントから外す
  if (ended && state.kind === "ready") return <p data-state="signed_out_elsewhere">{t("signout.ended")}</p>;
  return <BootScreen deps={deps} state={state} online={online} entry={entry} message={view.message} />;
}

// 起動の状態ごとのページ。サインアウトの途中と後のページは、呼ぶ側（Content）が先に出す
function BootScreen({ deps, state, online, entry, message }: { deps: AppDeps; state: Exclude<BootState, { kind: "signing_out" }>; online: boolean; entry: SignoutEntry | null; message: SignoutView["message"] }) {
  const { t } = useI18n();
  if (HELP_ONLY.has(state.kind) && matchPath(routePath("R30"), window.location.pathname) !== null) return <SignedOutHelp />;
  switch (state.kind) {
    case "config_unavailable":
      return <ErrorNotice code="config_unavailable" onRetry={deps.reload} />;
    case "login_waiting":
      return <p data-state="login_waiting">{t("boot.loginWaiting")}</p>;
    case "signin":
      return <Signin state={state} online={online} />;
    case "first_signin":
      return <FirstSignin deps={deps} state={state} online={online} />;
    case "restore_unavailable":
      return <ErrorNotice code="unavailable" onRetry={deps.reload} />;
    case "returning": {
      const { retry } = state;
      if (state.error === undefined) return <p data-state="returning">{t("boot.returning")}</p>;
      return <ErrorNotice code={state.error} onRetry={retry && (() => void retry())} />;
    }
    case "ready":
      return (
        <SignoutContext value={entry}>
          {message === null ? null : (
            <p className="nd-note" role="status">
              {t(message)}
            </p>
          )}
          <Ready deps={deps} state={state} />
        </SignoutContext>
      );
  }
}

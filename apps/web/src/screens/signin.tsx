import type { WebConfig } from "@nd-factory/contracts/web-config";
import { type ReactNode, useRef, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { helpPath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";

type Idp = WebConfig["idps"][number];

const ACTION_KEYS: Record<Idp, MessageKey> = { google: "signin.idps.google", github: "signin.idps.github" };

// 各社のロゴ（#718）。色は各社のブランドの決まりのまま。GitHub のロゴは文字の色（currentColor）で塗る
const IDP_LOGOS: Record<Idp, ReactNode> = {
  google: (
    <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  ),
  github: (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"
      />
    </svg>
  ),
};

// R1。選択肢はフロントの設定の値の idps だけから出す。設定していない IdP は選べない。
// moved が真なら、古い URL から移ってきたので、カードの上に URL が変わった知らせを出す。知らせは閉じられる（#693・#718）。
// children は、カードの中の説明の下に出す告知（サインインの失敗・サインアウトの結果）。
// onRestart があれば、各社のボタンの下に、サインインの途中の状態を捨てて最初からやり直す操作を出す（#1157）
export type SigninProps = {
  idps: readonly Idp[];
  onSignin: (idp: Idp) => void;
  onRestart?: () => void;
  offline: boolean;
  moved?: boolean;
  children?: ReactNode;
};

export function SigninScreen({ idps, onSignin, onRestart, offline, moved = false, children }: SigninProps) {
  const { t } = useI18n();
  const [noticeOpen, setNoticeOpen] = useState(moved);
  const title = useRef<HTMLHeadingElement>(null);
  // 閉じるボタンが消えた後も、キーボードの位置を見失わないよう、カードの見出しへ移す
  const closeNotice = () => {
    setNoticeOpen(false);
    title.current?.focus();
  };
  return (
    <section data-state="signin" className="nd-signin">
      {noticeOpen ? (
        <div className="nd-signin-notice" role="note" data-part="moved-notice">
          <p>{t("signin.moved")}</p>
          <button type="button" aria-label={t("common.close")} onClick={closeNotice}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      ) : null}
      <div className="nd-signin-card">
        <p className="nd-signin-brand">
          <svg viewBox="0 0 512 512" aria-hidden="true" focusable="false">
            <rect width="512" height="512" rx="96" />
            <path d="M128 384V160l64 64v-64l64 64v-64h128v224z" />
          </svg>
          <span>{t("app.name")}</span>
        </p>
        <h1 ref={title} tabIndex={-1}>
          {t("signin.title")}
        </h1>
        <p className="nd-note">{t("signin.description")}</p>
        {children}
        <div className="nd-signin-idps">
          {idps.map((idp) => (
            <Button key={idp} data-idp={idp} needsConnection={offline} onClick={() => onSignin(idp)}>
              {IDP_LOGOS[idp]}
              <span>{t(ACTION_KEYS[idp])}</span>
            </Button>
          ))}
        </div>
        {onRestart === undefined ? null : (
          <div className="nd-signin-restart">
            <p className="nd-note">{t("signin.restartHint")}</p>
            <Button data-part="signin-restart" needsConnection={offline} onClick={onRestart}>
              {t("signin.restart")}
            </Button>
          </div>
        )}
        {/* ルーターの外のページなので、読み込み直して開く */}
        <a className="nd-signin-help" href={helpPath()}>
          {t("signin.help")}
        </a>
      </div>
    </section>
  );
}

// 初めて見るログインでサインインした後の案内（#720）。既に別の方法で使っている人を、そちらでのサインインと設定での連携へ導き、
// 「新しく始める」を押したときだけ利用者を作る。busy の間は二重に押せない
export type FirstSigninProps = { onStart: () => void; onBack: () => void; offline: boolean; busy: boolean };

export function FirstSigninScreen({ onStart, onBack, offline, busy }: FirstSigninProps) {
  const { t } = useI18n();
  return (
    <section data-state="first_signin" className="nd-signin">
      <div className="nd-signin-card">
        <h1>{t("signin.first.title")}</h1>
        <p className="nd-note">{t("signin.first.description")}</p>
        <div className="nd-signin-idps">
          <Button data-part="first-back" disabled={busy} onClick={onBack}>
            {t("signin.first.back")}
          </Button>
          <Button data-part="first-start" variant="primary" needsConnection={offline} disabled={busy} onClick={onStart}>
            {t("signin.first.start")}
          </Button>
        </div>
      </div>
    </section>
  );
}

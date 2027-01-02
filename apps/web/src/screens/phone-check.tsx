import { useEffect, useEffectEvent, useRef } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatDateTime } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { isResult, type PhoneAsk, type PhoneRequest, type Shown, usePhoneCheck } from "./shared/phone-check-state.ts";

// スマートフォンの確かめのページ（docs/nd-factory/mfa-phone.md の「スマートフォンの側」）。開いているページの上に全体を覆って出す

type View = Shown | { readonly kind: "offline" };
type AnsweringView = Extract<View, { request: PhoneRequest }>;
type Check = ReturnType<typeof usePhoneCheck>;

export function PhoneCheck(props: { readonly client: RouteClient<"R14">; readonly io: ScreenIo; readonly online: boolean; readonly ask: PhoneAsk | null }) {
  const { t } = useI18n();
  const check = usePhoneCheck(props);
  const { shown } = check;
  if (shown === null) return null;
  // 済んだ結果のほかは、つながらない間は答えられない
  const view: View = props.online || isResult(shown) ? shown : { kind: "offline" };
  return (
    <FormDialog open title={t(`phoneCheck.title.${isResult(shown) ? shown.kind : "ask"}`)} closeLabel={t("common.close")} onClose={check.close}>
      <Body key={view.kind} view={view} check={check} />
    </FormDialog>
  );
}

function Body({ view, check }: { readonly view: View; readonly check: Check }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  // 押したボタンが表示の替わりに消えても、フォーカスをページの中に残す
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  return (
    <div ref={ref} className="nd-phone-check" data-view={view.kind} tabIndex={-1}>
      {"request" in view ? <Answering view={view} check={check} /> : <Told kind={view.kind} />}
      {view.kind === "error" ? (
        <Button variant="primary" onClick={check.reload}>
          {t("phoneCheck.reload")}
        </Button>
      ) : null}
    </div>
  );
}

const TOLD: Readonly<Record<Exclude<View, AnsweringView>["kind"], { readonly tone?: "waiting" | "stopped" | "failed"; readonly next?: MessageKey }>> = {
  loading: {},
  error: { tone: "failed" },
  offline: { tone: "stopped" },
  answered: { tone: "waiting" },
  wrong: { tone: "failed", next: "phoneCheck.wrongNext" },
  refused: { tone: "waiting", next: "phoneCheck.refusedNext" },
  ended: { next: "phoneCheck.endedNext" },
};

/** 依頼の中身を出さない表示の文 */
function Told({ kind }: { readonly kind: keyof typeof TOLD }) {
  const { t } = useI18n();
  const { tone, next } = TOLD[kind];
  return (
    <>
      <p role={tone === "failed" || tone === "stopped" ? "alert" : "status"} data-tone={tone}>
        {t(`phoneCheck.${kind}`)}
      </p>
      {next === undefined ? null : <p>{t(next)}</p>}
    </>
  );
}

/** 何の操作か・どの PC か・いつか */
function Facts({ request: { operation, os, browser, created_at } }: { readonly request: PhoneRequest }) {
  const { t, locale, timeZone } = useI18n();
  const osName = os === null ? null : t(`local.queue.acceptance.detail.os.${os}`);
  return (
    <dl>
      <dt>{t("phoneCheck.operation")}</dt>
      <dd>{t(`phoneCheck.operations.${operation.replace(".", "_")}` as MessageKey)}</dd>
      <dt>{t("phoneCheck.pc")}</dt>
      <dd>{osName !== null && browser !== null ? t("phoneCheck.pcName", { os: osName, browser }) : (osName ?? browser ?? t("phoneCheck.pcUnknown"))}</dd>
      <dt>{t("phoneCheck.at")}</dt>
      <dd>{formatDateTime(created_at, { locale, timeZone })}</dd>
    </dl>
  );
}

function Answering({ view, check }: { readonly view: AnsweringView; readonly check: Check }) {
  const { t } = useI18n();
  const { kind, digits, request, isUnsent = false } = view;
  return (
    <>
      <Facts request={request} />
      {kind === "enter" && isUnsent ? (
        <p role="alert" data-tone="failed">
          {t("phoneCheck.unsent")}
        </p>
      ) : null}
      {kind === "enter" ? <strong>{t("phoneCheck.enter")}</strong> : null}
      <div className="nd-phone-digits" role="status" aria-label={digits === "" ? t("phoneCheck.noDigits") : t("phoneCheck.digits", { digits: [...digits].join(" ") })}>
        <span>{digits[0]}</span>
        <span>{digits[1]}</span>
      </div>
      {kind === "enter" ? <Pad check={check} /> : null}
      {kind === "again" ? (
        <>
          <Button variant="primary" onClick={() => check.start(view)}>
            {t("phoneCheck.start")}
          </Button>
          <p className="nd-note">{t("phoneCheck.again")}</p>
          <Button onClick={() => check.retype(view)}>{t("phoneCheck.retype")}</Button>
        </>
      ) : null}
      {kind === "checking" || kind === "sending" ? <p role="status">{t(`phoneCheck.${kind}`)}</p> : <Button onClick={() => check.refuse(view)}>{t("phoneCheck.refuse")}</Button>}
    </>
  );
}

/** 数字のボタン。端末のキーボードを開かせないよう、入力欄を置かない。つないだキーボードの数字も受ける */
function Pad({ check }: { readonly check: Check }) {
  const { t } = useI18n();
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (/^\d$/.test(event.key)) check.press(event.key);
    else if (event.key === "Backspace") check.erase();
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);
  const digit = (n: number) => (
    <Button key={n} onClick={() => check.press(String(n))}>
      {n}
    </Button>
  );
  return (
    <>
      <div className="nd-phone-pad" role="group" aria-label={t("phoneCheck.pad")}>
        {[1, 2, 3, 4, 5, 6, 7, 8, 9].map(digit)}
        <span />
        {digit(0)}
        <Button onClick={check.erase}>{t("phoneCheck.erase")}</Button>
      </div>
      <p className="nd-note">{t("phoneCheck.hint")}</p>
    </>
  );
}

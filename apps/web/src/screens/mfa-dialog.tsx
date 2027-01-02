import { type ComponentProps, type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatDateTime } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { CopyResult, useCopy } from "../ui/copy-button.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { disconnectBrowser, useBrowserLink } from "./local/browser-link.ts";
import { hasUsable, type MfaGoal, type MfaView, operationOf, type PhoneEnd, useMfaDialog } from "./shared/mfa-dialog-state.ts";
import { useTicker } from "./shared/poll.ts";
import { onStaleReads } from "./shared/stale-reads.ts";

// 本人の確認・方法の登録・登録し直しのダイアログ（docs/nd-factory/mfa.md の「フロント」）。押した操作の上に出し、終わると元の操作へ戻る

type Dialog = ReturnType<typeof useMfaDialog>;
type ViewOf<K extends MfaView["kind"]> = Extract<MfaView, { kind: K }>;

const TITLES: Readonly<Record<Exclude<MfaView["kind"], "phoneEnded">, MessageKey>> = {
  loading: "mfa.title.confirm",
  passkey: "mfa.title.confirm",
  code: "mfa.title.confirm",
  locked: "mfa.title.confirm",
  failed: "mfa.title.confirm",
  phoneSending: "mfa.phone.title.wait",
  phoneWait: "mfa.phone.title.wait",
  phoneLimited: "mfa.phone.title.limited",
  connected: "mfa.title.connected",
  choose: "mfa.title.first",
  app: "mfa.title.app",
  codes: "mfa.title.codes",
  codesLost: "mfa.title.codes",
  lost: "mfa.title.lost",
};

function titleOf({ view, redoUntil }: Dialog): MessageKey {
  if (view.kind === "phoneEnded") return `mfa.phone.title.${view.why}`;
  if (view.kind === "choose" && redoUntil !== null) return "mfa.title.redo";
  return view.kind === "passkey" && view.purpose === "register_passkey" ? "mfa.title.passkey" : TITLES[view.kind];
}

type Props = { readonly goal: MfaGoal; readonly client: RouteClient<"R14">; readonly io: ScreenIo; readonly online: boolean; readonly onEnd: (isDone: boolean) => void };

export function MfaDialog({ online, ...input }: Props) {
  const { t } = useI18n();
  const dialog = useMfaDialog(input);
  const [isSaved, setSaved] = useState(false);
  const { view } = dialog;
  // 受け取ったコードは、つながらなくなっても出し続ける
  const isOffline = !online && view.kind !== "codes";
  const name = isOffline ? "offline" : view.kind;
  const codes = view.kind === "codes" ? { confirmLabel: t("mfa.codes.next"), confirmDisabled: !isSaved, onConfirm: dialog.finish } : {};
  return (
    <FormDialog open title={t(titleOf(dialog))} closeLabel={t(view.kind === "codes" ? "common.close" : "common.cancel")} onClose={dialog.close} {...codes}>
      <Body key={name} name={name}>
        {isOffline ? <p role="alert">{t("mfa.offline")}</p> : <Shown dialog={dialog} goal={input.goal} onSaved={() => setSaved(true)} />}
      </Body>
    </FormDialog>
  );
}

function Body({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // 押したボタンが表示の替わりに消えても、フォーカスをダイアログの中に残す
  useEffect(() => (ref.current?.querySelector("input") ?? ref.current)?.focus({ preventScroll: true }), []);
  return (
    <div ref={ref} className="nd-mfa" data-view={name} tabIndex={-1}>
      {children}
    </div>
  );
}

function Shown({ dialog, goal, onSaved }: { readonly dialog: Dialog; readonly goal: MfaGoal; readonly onSaved: () => void }) {
  const { t } = useI18n();
  const { view, note } = dialog;
  const reason = <p>{t(`mfa.reason.${operationOf(goal).replace(".", "_")}` as MessageKey)}</p>;
  const told = note === null ? null : <p role="status">{t(note)}</p>;
  switch (view.kind) {
    case "loading":
      return <p role="status">{t("common.loading")}</p>;
    case "passkey":
      return (
        <>
          {view.purpose === "confirm_passkey" ? reason : null}
          {told}
          <Passkey view={view} dialog={dialog} />
        </>
      );
    case "code":
      return (
        <>
          {reason}
          {told}
          <CodeForm label={t("mfa.code.label")} action={t("mfa.code.send")} isWrong={view.isWrong} isBusy={dialog.isBusy} onSend={dialog.sendCode} />
          <UsePhone dialog={dialog} />
          <UsePasskey dialog={dialog} />
          <p className="nd-note">{t("mfa.keep")}</p>
          <ToLost dialog={dialog} />
          <Prepare dialog={dialog} />
        </>
      );
    case "locked":
      return <Locked until={view.until} dialog={dialog} />;
    case "phoneSending":
      return (
        <>
          {told}
          <p role="status">{t("mfa.phone.sending")}</p>
          <OtherThanPhone dialog={dialog} />
        </>
      );
    case "phoneWait":
      return (
        <>
          {told}
          <PhoneWait view={view} dialog={dialog} />
        </>
      );
    case "phoneEnded":
      return <PhoneEnded why={view.why} dialog={dialog} />;
    case "phoneLimited":
      return <PhoneLimited until={view.until} dialog={dialog} />;
    case "connected":
      return <Connected dialog={dialog} />;
    case "choose":
      return <Choose dialog={dialog} />;
    case "app":
      return (
        <>
          {told}
          <AppKey uri={view.uri} />
          <CodeForm label={t("mfa.app.label")} action={t("mfa.app.send")} isWrong={view.isWrong} isBusy={dialog.isBusy} onSend={(code) => dialog.sendAppCode(view, code)} />
          <ToChoose dialog={dialog} />
        </>
      );
    case "codes":
      return <Codes view={view} onSaved={onSaved} />;
    case "codesLost":
      return (
        <>
          <p role="alert">{t("mfa.codes.notReceived")}</p>
          <Button variant="primary" onClick={dialog.renew}>
            {t("mfa.codes.renew")}
          </Button>
        </>
      );
    case "lost":
      return (
        <>
          {told}
          <Lost isWrong={view.isWrong} dialog={dialog} />
        </>
      );
    case "failed":
      return (
        <>
          <p className="nd-error" role="alert">
            {t(view.error)}
          </p>
          {view.retry === null ? null : (
            <Button variant="primary" onClick={view.retry}>
              {t("common.retry")}
            </Button>
          )}
        </>
      );
  }
}

// ---- 確かめる ----

function UsePasskey({ dialog, isPrimary = false }: { readonly dialog: Dialog; readonly isPrimary?: boolean }) {
  const { t } = useI18n();
  return hasUsable(dialog.methods, "passkey") ? (
    <Button variant={isPrimary ? "primary" : "normal"} onClick={() => dialog.passkey("confirm_passkey")}>
      {t("mfa.passkey.use")}
    </Button>
  ) : null;
}

function UseCode({ dialog }: { readonly dialog: Dialog }) {
  const { t } = useI18n();
  return hasUsable(dialog.methods, "totp") ? <Button onClick={dialog.toCode}>{t("mfa.code.use")}</Button> : null;
}

function ToLost({ dialog }: { readonly dialog: Dialog }) {
  const { t } = useI18n();
  return <Button onClick={dialog.toLost}>{t("mfa.lost.open")}</Button>;
}

/** 最初の登録と登録し直しでだけ、方法を選び直せる */
function ToChoose({ dialog }: { readonly dialog: Dialog }) {
  const { t } = useI18n();
  return dialog.isFresh ? <Button onClick={dialog.toChoose}>{t("mfa.back")}</Button> : null;
}

function Passkey({ view: { purpose, isAsking, error }, dialog }: { readonly view: ViewOf<"passkey">; readonly dialog: Dialog }) {
  const { t } = useI18n();
  return (
    <>
      {error === undefined ? null : <p role="alert">{t(error)}</p>}
      {isAsking ? (
        <p role="status">{t("mfa.passkey.asking")}</p>
      ) : (
        <Button variant="primary" onClick={() => dialog.passkey(purpose)}>
          {t("mfa.passkey.retry")}
        </Button>
      )}
      {purpose === "register_passkey" ? (
        <ToChoose dialog={dialog} />
      ) : (
        <>
          <UsePhone dialog={dialog} />
          <UseCode dialog={dialog} />
          <p className="nd-note">{t("mfa.keep")}</p>
          <ToLost dialog={dialog} />
          <Prepare dialog={dialog} />
        </>
      )}
    </>
  );
}

function Locked({ until, dialog }: { readonly until: string | null; readonly dialog: Dialog }) {
  const { t, locale, timeZone } = useI18n();
  return (
    <>
      <p className="nd-mfa-note" role="alert">
        {until === null ? t("mfa.locked.untilConfirmed") : t("mfa.locked.until", { until: formatDateTime(until, { locale, timeZone }) })}
      </p>
      <UsePasskey dialog={dialog} isPrimary />
      <UsePhone dialog={dialog} />
      {dialog.isFresh ? <ToChoose dialog={dialog} /> : <ToLost dialog={dialog} />}
      <Prepare dialog={dialog} />
    </>
  );
}

// ---- スマートフォンで確かめる（docs/nd-factory/mfa-phone.md の「PC の側」） ----

function UsePhone({ dialog }: { readonly dialog: Dialog }) {
  const { t } = useI18n();
  return dialog.phone === "ready" ? (
    <>
      <Button onClick={dialog.sendPhone}>{t("mfa.phone.use")}</Button>
      <p className="nd-note">{t("mfa.phone.what")}</p>
    </>
  ) : null;
}

/** 準備が足りない PC に出す手順。スマートフォンで行うので、このダイアログを開いたまま読めるようにする */
function Prepare({ dialog }: { readonly dialog: Dialog }) {
  const { t } = useI18n();
  return dialog.phone === "prepare" ? (
    <div data-part="phone-prepare">
      <p>{t("mfa.phone.prepare.needed")}</p>
      <details>
        <summary>{t("mfa.phone.prepare.open")}</summary>
        {(["apple", "android"] as const).map((device) => (
          <section key={device}>
            <strong>{t(`mfa.phone.prepare.${device}.name`)}</strong>
            <ol>
              {device === "apple" ? <li>{t("mfa.phone.prepare.apple.home")}</li> : null}
              {device === "apple" ? <li>{t("mfa.phone.prepare.apple.signIn")}</li> : null}
              <li>{t("mfa.phone.prepare.notice")}</li>
              <li>{t("mfa.phone.prepare.passkey")}</li>
            </ol>
          </section>
        ))}
        <p className="nd-note">{t("mfa.phone.prepare.synced")}</p>
      </details>
    </div>
  ) : null;
}

function OtherThanPhone({ dialog }: { readonly dialog: Dialog }) {
  const { t } = useI18n();
  return (
    <>
      <p className="nd-note">{t("mfa.phone.others")}</p>
      <UsePasskey dialog={dialog} />
      <UseCode dialog={dialog} />
    </>
  );
}

function PhoneWait({ view: { number, expiresAt }, dialog }: { readonly view: ViewOf<"phoneWait">; readonly dialog: Dialog }) {
  const { t } = useI18n();
  return (
    <>
      <p>{t("mfa.phone.enter")}</p>
      {/* 読み上げでは 1 桁ずつ読ませる */}
      <p className="nd-mfa-number" role="img" aria-label={t("mfa.phone.number", { digits: [...number].join(" ") })}>
        {number}
      </p>
      <p role="status">{t(dialog.isBusy ? "mfa.phone.redeeming" : "mfa.phone.waiting")}</p>
      {dialog.isBusy ? null : <PhoneLeft expiresAt={expiresAt} leftMs={dialog.leftMs} />}
      <p className="nd-note">{t("mfa.phone.notArrived")}</p>
      <OtherThanPhone dialog={dialog} />
    </>
  );
}

/** 残りの時間。毎秒替わるので、読み上げの知らせにはしない */
function PhoneLeft({ expiresAt, leftMs }: { readonly expiresAt: string; readonly leftMs: (expiresAt: string) => number }) {
  const { t } = useI18n();
  useTicker(1_000);
  const seconds = Math.ceil(leftMs(expiresAt) / 1_000);
  return <p data-part="phone-left">{t("mfa.phone.left", { left: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` })}</p>;
}

function PhoneEnded({ why, dialog }: { readonly why: PhoneEnd; readonly dialog: Dialog }) {
  const { t } = useI18n();
  return (
    <>
      <p className="nd-mfa-note" role="alert">
        {t(`mfa.phone.ended.${why}`)}
      </p>
      <Button variant="primary" onClick={dialog.sendPhone}>
        {t(why === "wrong" ? "mfa.phone.newNumber" : "mfa.phone.again")}
      </Button>
      <OtherThanPhone dialog={dialog} />
    </>
  );
}

function PhoneLimited({ until, dialog }: { readonly until: string; readonly dialog: Dialog }) {
  const { t, locale, timeZone } = useI18n();
  return (
    <>
      <p className="nd-mfa-note" role="alert">
        {t("mfa.phone.limited", { until: formatDateTime(until, { locale, timeZone }) })}
      </p>
      <OtherThanPhone dialog={dialog} />
    </>
  );
}

/** AI がこのブラウザーの Chrome を使っている。つないだのがこのタブなら、ここで切断できる */
function Connected({ dialog: { start } }: { readonly dialog: Dialog }) {
  const { t } = useI18n();
  const isHere = useBrowserLink() !== null;
  const [isCutting, setCutting] = useState(false);
  const resume = useRef(start);
  useEffect(() => {
    resume.current = start;
  });
  // API に終わりが載ってから続ける。先に送ると、まだつながっているとして断られる
  useEffect(() => (isCutting ? onStaleReads(["browser_connections.list"], () => resume.current()) : undefined), [isCutting]);
  const cut = () => {
    setCutting(true);
    disconnectBrowser("page");
  };
  return (
    <>
      <p className="nd-mfa-note" role="alert">
        {t("mfa.connected.why")}
      </p>
      <p>{t("mfa.connected.next")}</p>
      {isCutting ? <p role="status">{t("mfa.connected.cutting")}</p> : null}
      <Button variant="primary" onClick={isHere ? cut : start}>
        {t(isHere ? "mfa.connected.cut" : "mfa.connected.resume")}
      </Button>
    </>
  );
}

/** コードの欄。書きかけを残す共通の欄を使わず、この欄が出ている間だけ値を持つ */
function CodeField({ label, error, ...input }: ComponentProps<"input"> & { readonly label: string; readonly error: MessageKey | null }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="nd-field">
      <label htmlFor={id}>{label}</label>
      <input {...input} id={id} className="nd-mfa-code" spellCheck={false} aria-invalid={error === null ? undefined : true} aria-describedby={error === null ? undefined : `${id}-error`} />
      {error === null ? null : (
        <p className="nd-error" id={`${id}-error`} role="alert">
          {t(error)}
        </p>
      )}
    </div>
  );
}

function CodeForm({ label, action, isWrong, isBusy, onSend }: { readonly label: string; readonly action: string; readonly isWrong: boolean; readonly isBusy: boolean; readonly onSend: (code: string) => void }) {
  const [code, setCode] = useState("");
  const digits = code.normalize("NFKC").replaceAll(/\D/g, "");
  const isReady = digits.length === 6;
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!isReady || isBusy) return;
    // 違ったコードは、2 度と通らない
    setCode("");
    onSend(digits);
  };
  return (
    <form onSubmit={send}>
      <CodeField label={label} error={isWrong ? "mfa.code.wrong" : null} value={code} onChange={(event) => setCode(event.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={7} />
      <Button type="submit" variant="primary" disabled={!isReady} busy={isBusy}>
        {action}
      </Button>
    </form>
  );
}

// ---- 登録する ----

function Choose({ dialog: { redoUntil, register } }: { readonly dialog: Dialog }) {
  const { t, locale, timeZone } = useI18n();
  return (
    <>
      <p>{redoUntil === null ? t("mfa.first.why") : t("mfa.redo.why", { until: formatDateTime(redoUntil, { locale, timeZone }) })}</p>
      <Button variant="primary" onClick={() => register("passkey")}>
        {t("mfa.add.passkey")}
      </Button>
      <p className="nd-note">{t("mfa.first.passkey")}</p>
      <Button onClick={() => register("totp")}>{t("mfa.add.app")}</Button>
      <p className="nd-note">{t("mfa.first.app")}</p>
    </>
  );
}

function AppKey({ uri }: { readonly uri: string }) {
  const { t } = useI18n();
  const { size, path } = useMemo(() => {
    const { data, size: cells } = encode(uri, { border: 2 });
    return { size: cells, path: data.flatMap((row, y) => row.flatMap((isDark, x) => (isDark ? [`M${x} ${y}h1v1h-1z`] : []))).join("") };
  }, [uri]);
  const key = (new URL(uri).searchParams.get("secret") ?? "").replaceAll(/(.{4})(?=.)/g, "$1 ");
  return (
    <>
      <p>{t("mfa.app.scan")}</p>
      <svg className="nd-mfa-qr" role="img" aria-label={t("mfa.app.qr")} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges">
        <path d={path} fill="#000" />
      </svg>
      <a className="nd-mfa-phone-only" href={uri}>
        {t("mfa.app.open")}
      </a>
      <details>
        <summary>{t("mfa.app.manual")}</summary>
        <p>{t("mfa.app.manualNext")}</p>
        <code data-part="key">{key}</code>
      </details>
    </>
  );
}

function Codes({ view: { codes, added }, onSaved }: { readonly view: ViewOf<"codes">; readonly onSaved: () => void }) {
  const { t } = useI18n();
  const shown = codes.map((code) => code.replaceAll(/(.{4})(?=.)/g, "$1-"));
  const text = `${shown.join("\n")}\n`;
  const { result, copy } = useCopy(text);
  const saved = useRef(onSaved);
  useEffect(() => {
    saved.current = onSaved;
  });
  useEffect(() => {
    if (result === "done") saved.current();
  }, [result]);
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "nd-factory-recovery-codes.txt";
    link.click();
    URL.revokeObjectURL(url);
    onSaved();
  };
  return (
    <>
      <p role="status">{t(added === null ? "mfa.codes.renewed" : "mfa.codes.added")}</p>
      <p>{t("mfa.codes.what")}</p>
      <ul className="nd-mfa-codes" aria-label={t("mfa.codes.title")}>
        {shown.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <p className="nd-mfa-note">{t("mfa.codes.bothLost")}</p>
      {added === "passkey" ? <p className="nd-note">{t("mfa.addApp")}</p> : null}
      <div className="nd-dialog-actions">
        <Button onClick={copy}>{t("copy.action")}</Button>
        <Button onClick={download}>{t("mfa.codes.download")}</Button>
      </div>
      <CopyResult result={result} />
      <p className="nd-note">{t("mfa.codes.saveFirst")}</p>
    </>
  );
}

// ---- 失ったとき ----

function Lost({ isWrong, dialog }: { readonly isWrong: boolean; readonly dialog: Dialog }) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const isEmpty = code.trim() === "";
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!isEmpty && !dialog.isBusy) dialog.sendRecoveryCode(code);
  };
  return (
    <>
      <p>{t("mfa.lost.why")}</p>
      <form onSubmit={send}>
        <CodeField label={t("mfa.codes.title")} error={isWrong ? "mfa.lost.wrong" : null} value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" autoCapitalize="characters" />
        <Button type="submit" variant="primary" disabled={isEmpty} busy={dialog.isBusy}>
          {t("mfa.lost.send")}
        </Button>
      </form>
      <ul>
        {(["old", "only", "notice"] as const).map((key) => (
          <li key={key}>{t(`mfa.lost.${key}`)}</li>
        ))}
      </ul>
      <details>
        <summary>{t("mfa.lost.noCode")}</summary>
        <p>{t("mfa.lost.noCodeNext")}</p>
      </details>
      {dialog.methods.some((method) => method.usable) ? <Button onClick={dialog.start}>{t("mfa.back")}</Button> : null}
    </>
  );
}

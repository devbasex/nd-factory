import { type ReactNode, useEffect, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { formatShortDateTime } from "../i18n/format.ts";
import { Button, Icon } from "../ui/button.tsx";
import { useDraft } from "../ui/draft.ts";
import type { Secret } from "./secret-parts.tsx";
import { type SecretReader, type SecretReadNote, useExpiry, usePressed } from "./shared/secret-reader.ts";

// 登録済みの値を伏せて出し、見せる・写す・今の値を入れて直す部品（docs/nd-factory/secret-view.md の「値の見え方」）。
// 読んだ値は部品の状態か、呼び手の開いている欄にだけ持ち、伏せたら捨てる

// 値の長さが分からないよう、いつも同じ数にする
const MASK = "••••••••";

function Mask({ label }: { label: "masked" | "covered" }) {
  const { t } = useI18n();
  return (
    <p className="nd-secret-value">
      <span aria-hidden="true">{MASK}</span>
      <span className="nd-visually-hidden">{t(`screens.secretValue.${label}`)}</span>
    </p>
  );
}

// 分までの時刻で出すので、その時刻に押しても断られないよう、次の分へ切り上げる
const fromMinute = (iso: string): string => new Date(Math.ceil(Date.parse(iso) / 60_000) * 60_000).toISOString();

// 伏せた欄のすぐ下に出す、読んでいる途中・つながらない・出せなかった理由
function ReadState({ isReading, online, note }: { isReading: boolean; online: boolean; note: SecretReadNote | null }) {
  const { t, locale, timeZone, now } = useI18n();
  if (isReading) return <p role="status">{t("screens.secretValue.reading")}</p>;
  if (!online) {
    return (
      <p className="nd-note" role="status" data-part="value-offline">
        {t("screens.secretValue.offline")}
      </p>
    );
  }
  return note === null ? null : (
    <p className="nd-error" role="alert" data-part="value-note">
      {t(note.key, note.at === undefined ? {} : { at: formatShortDateTime(fromMinute(note.at), now(), { locale, timeZone }) })}
    </p>
  );
}

/** 伏せた値と、目のアイコンと「コピー」。値が入れ替わったら捨てるよう、呼び手が key に値の日時を渡す */
export function SecretValue({ secret, reader, online }: { secret: Secret; reader: SecretReader; online: boolean }) {
  const { t } = useI18n();
  const [shown, setShown] = useState<string | null>(null);
  const [isReading, setReading] = useState(false);
  const [note, setNote] = useState<SecretReadNote | null>(null);
  const [isCopied, setCopied] = useState(false);
  const hide = () => setShown(null);
  const begin = usePressed(() => {
    hide();
    setReading(false);
  });
  useExpiry(shown !== null, reader.clock, hide);
  const readThen = async (use: (value: string, isWanted: () => boolean) => Promise<void> | void) => {
    const isWanted = begin();
    setNote(null);
    setCopied(false);
    setReading(true);
    const read = await reader.read(secret.secret_id, isWanted);
    if (!isWanted()) return;
    setReading(false);
    if (read.kind === "refused") setNote(read.note);
    if (read.kind === "value") await use(read.value, isWanted);
  };
  const copy = async (value: string, isWanted: () => boolean) => {
    const isWritten = await navigator.clipboard.writeText(value).then(
      () => true,
      () => false,
    );
    if (!isWanted()) return;
    if (isWritten) setCopied(true);
    else setNote({ key: "screens.secretValue.copyFailed" });
  };
  const { name } = secret;
  return (
    <>
      <div className="nd-secret-shown">
        {shown === null ? (
          <Mask label="masked" />
        ) : (
          // スクロールする欄なので、キーボードでも届くようにする
          <pre className="nd-secret-value" tabIndex={0} role="region" aria-label={t("screens.secretValue.valueOf", { name })}>
            {shown}
          </pre>
        )}
        <Button
          disabled={!online && shown === null}
          busy={isReading}
          data-part="value-eye"
          aria-label={t(shown === null ? "screens.secretValue.show" : "screens.secretValue.hide", { name })}
          onClick={() => (shown === null ? void readThen(setShown) : hide())}
        >
          <Icon>
            <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6" />
            {shown === null ? null : <path d="M4 4l16 16" />}
          </Icon>
        </Button>
        <Button disabled={!online} busy={isReading} data-part="value-copy" aria-label={t("screens.secretValue.copyOf", { name })} onClick={() => void readThen(copy)}>
          {t("copy.action")}
        </Button>
      </div>
      {shown === null ? null : <p className="nd-note">{t("screens.secretValue.hidesSoon")}</p>}
      {isCopied ? <p role="status">{t("screens.secretValue.copied")}</p> : null}
      <ReadState {...{ isReading, online, note }} />
    </>
  );
}

/** 欄に入れた今の値。valueAt は、読んだ版の行が持つ値の日時で、行が古くて分からなければ undefined */
export type FilledValue = { readonly value: string; readonly version: number; readonly valueAt: string | null | undefined };

// 改行の入力欄は CRLF を LF に変える。元の改行がすべて CRLF なら LF で直し、送る前に戻して、直していない行まで変えない
const isCrlf = (value: string): boolean => value.includes("\r\n") && !/(^|[^\r])\n/.test(value);
const toField = (value: string): string => (isCrlf(value) ? value.replaceAll("\r\n", "\n") : value);
const fromField = (original: string, text: string): string => (isCrlf(original) ? text.replaceAll("\n", "\r\n") : text);

/** 入れ替えで照らす版。欄に今の値を入れていれば読んだ時の版にし、値のほかだけが変わったと分かるときは今の版にする */
export function versionToReplace(base: Secret, filled: FilledValue | undefined): number {
  if (filled === undefined) return base.version;
  const isValueSame = filled.valueAt !== undefined && base.value_updated_at === filled.valueAt && base.version > filled.version;
  return isValueSame ? base.version : filled.version;
}

type FillOptions = { secret: Secret; reader: SecretReader | null; online: boolean; text: string; filled: FilledValue | undefined; onFill: (text: string, filled: FilledValue) => void; onDrop: (filled: FilledValue) => void; onCancel: () => void };

/** 「今の値を入れて直す」と、1 分のあいだ入力が無いときに欄を伏せること */
export function useFill({ secret, reader, online, text, filled, onFill, onDrop, onCancel }: FillOptions) {
  const [isReading, setReading] = useState(false);
  const [isCovered, setCovered] = useState(false);
  const [note, setNote] = useState<SecretReadNote | null>(null);
  const begin = usePressed(() => {
    setReading(false);
    if (filled !== undefined) onCancel();
  });
  useExpiry(filled !== undefined && !isCovered, reader?.clock, () => setCovered(true), text);
  // 値は呼び手の状態にあり、1 分を数えるのはこの部品なので、行が一覧から消えたら値も捨てる。残すと、行が戻ったときに確認なしで見える
  useEffect(() => (filled === undefined ? undefined : () => onDrop(filled)), [filled]);
  // 伏せている間は欄が消えるので、書きかけがあることをここで持つ
  useDraft(text, filled === undefined ? undefined : toField(filled.value));
  const fill = async () => {
    if (reader === null) return;
    const isWanted = begin();
    setNote(null);
    setReading(true);
    const read = await reader.read(secret.secret_id, isWanted);
    if (!isWanted()) return;
    setReading(false);
    if (read.kind === "refused") setNote(read.note);
    if (read.kind === "value") onFill(toField(read.value), { value: read.value, version: read.version, valueAt: secret.version === read.version ? secret.value_updated_at : undefined });
  };
  const toSend = filled === undefined ? text : fromField(filled.value, text);
  return {
    toSend,
    isReady: toSend !== "" && toSend !== filled?.value && !isReading && !isCovered,
    isFilled: filled !== undefined,
    // 書きかけの文を消さないよう、空の欄でだけ選べる
    canFill: reader !== null && secret.has_value && filled === undefined && text === "",
    fill: () => void fill(),
    uncover: () => setCovered(false),
    isReading,
    isCovered,
    online,
    note,
  };
}

/** 値の欄（children）と、今の値を入れる操作。読んでいる間と伏せている間は、欄の代わりに伏せた形を出す */
export function FillArea({ area, children }: { area: ReturnType<typeof useFill>; children: ReactNode }) {
  const { t } = useI18n();
  if (area.isCovered) {
    return (
      <>
        <Mask label="covered" />
        <p>{t("screens.secretValue.coveredNote")}</p>
        <Button data-part="value-uncover" onClick={area.uncover}>
          {t("screens.secretValue.uncover")}
        </Button>
      </>
    );
  }
  return (
    <>
      {area.isReading ? <Mask label="masked" /> : children}
      {area.isFilled ? (
        <p className="nd-note" role="status">
          {t("screens.secretValue.filled")}
        </p>
      ) : null}
      {area.canFill ? (
        <>
          <Button disabled={!area.online} busy={area.isReading} data-part="value-fill" onClick={area.fill}>
            {t("screens.secretValue.fill")}
          </Button>
          <ReadState isReading={area.isReading} online={area.online} note={area.note} />
        </>
      ) : null}
    </>
  );
}

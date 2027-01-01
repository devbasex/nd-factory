import { useEffect, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";

const SHOWN_MS = 2000;

/** 文をクリップボードへ写す操作と、押した後に少しの間だけ出す結果 */
export function useCopy(text: string): { result: "done" | "failed" | null; copy: () => void } {
  const [result, setResult] = useState<"done" | "failed" | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => setResult(null), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setResult("done");
    } catch {
      setResult("failed");
    }
  };
  return { result, copy: () => void copy() };
}

/**
 * 文をクリップボードへ写すボタン。labelKey は、何を写すかを言う読み上げの名前（見える文字の「コピー」を含める）で、values はその差し込みの値。
 * named なら、その名前をボタンの文字にも出す。shown なら、写す前のボタンの文字をそれにする（短いセッション ID のように、写す値そのものを出すとき）。
 * announce なら、写した結果を読み上げにも伝える
 */
export function CopyButton({ text, labelKey, values, named = false, shown, announce = false, className }: { text: string; labelKey: MessageKey; values?: Readonly<Record<string, string>>; named?: boolean; shown?: string; announce?: boolean; className?: string }) {
  const { t } = useI18n();
  const { result, copy } = useCopy(text);
  return (
    <>
      <button type="button" className={className === undefined ? "nd-copy" : `nd-copy ${className}`} aria-label={result === null ? t(labelKey, values) : undefined} onClick={copy}>
        {result === null && shown !== undefined ? shown : t(result === null ? (named ? labelKey : "copy.action") : `copy.${result}`, values)}
      </button>
      {announce ? (
        <span className="nd-visually-hidden" role="status">
          {result === null ? null : t(`copy.${result}`)}
        </span>
      ) : null}
    </>
  );
}

/** useCopy の結果を、写した後の少しの間だけ読み上げにも伝える。写していなければ何も出さない */
export function CopyResult({ result }: { result: "done" | "failed" | null }) {
  const { t } = useI18n();
  return result === null ? null : (
    <p className="nd-note" role="status" data-part="copy-result">
      {t(`copy.${result}`)}
    </p>
  );
}

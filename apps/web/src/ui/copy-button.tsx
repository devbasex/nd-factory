import { useEffect, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";

const SHOWN_MS = 2000;

/** 文をクリップボードへ写すボタン。labelKey は、何を写すかを言う読み上げの名前（見える文字の「コピー」を含める）。named なら、その名前をボタンの文字にも出す */
export function CopyButton({ text, labelKey, named = false }: { text: string; labelKey: MessageKey; named?: boolean }) {
  const { t } = useI18n();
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
  return (
    <button type="button" className="nd-copy" aria-label={result === null ? t(labelKey) : undefined} onClick={() => void copy()}>
      {t(result === null ? (named ? labelKey : "copy.action") : `copy.${result}`)}
    </button>
  );
}

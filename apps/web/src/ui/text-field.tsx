import { useId } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { useDraft } from "./draft.ts";

// secret は秘密の値（持ち込みのキーなど）の欄で、値を伏せて出し、ブラウザーに覚えさせない
// multiline は、改行を含む文（ファイルの中身など）の欄
// saved は保存済みの値で、欄の文が同じなら書きかけに数えない
// suggestions は選べる候補で、候補に無い値も書ける
export type TextFieldProps = { label: string; value: string; onChange: (value: string) => void; errorKey?: MessageKey; saved?: string; secret?: boolean; maxLength?: number; multiline?: boolean; suggestions?: readonly string[] };

export function TextField({ label, value, onChange, errorKey, saved, secret = false, maxLength, multiline = false, suggestions = [] }: TextFieldProps) {
  const { t } = useI18n();
  useDraft(value, saved);
  const id = useId();
  const error = `${id}-error`;
  const list = suggestions.length === 0 ? undefined : `${id}-list`;
  const common = { id, value, maxLength, "aria-invalid": errorKey !== undefined, "aria-describedby": errorKey === undefined ? undefined : error };
  return (
    <div className="nd-field">
      <label htmlFor={id}>{label}</label>
      {multiline ? (
        // 綴りの検査は、ブラウザーの設定によって文を外へ送るので、秘密の値では切る
        <textarea {...common} rows={6} {...(secret ? { autoComplete: "off", spellCheck: false } : {})} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input {...common} list={list} {...(secret ? { type: "password", autoComplete: "off" } : {})} onChange={(event) => onChange(event.target.value)} />
      )}
      {list === undefined ? null : (
        <datalist id={list}>
          {suggestions.map((text) => (
            <option key={text} value={text} />
          ))}
        </datalist>
      )}
      {errorKey === undefined ? null : (
        <span className="nd-error" id={error}>
          {t(errorKey)}
        </span>
      )}
    </div>
  );
}

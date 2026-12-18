import { useId } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { useDraft } from "./draft.ts";

// secret は秘密の値（シークレットの値など）の欄で、値を伏せて出し、ブラウザーに覚えさせない
// multiline は、改行を含む文（ファイルの中身など）の欄
// saved は保存済みの値で、欄の文が同じなら書きかけに数えない
// suggestions は選べる候補で、候補に無い値も書ける
export type TextFieldProps = { label: string; value: string; onChange: (value: string) => void; errorKey?: MessageKey; saved?: string; secret?: boolean; maxLength?: number; multiline?: boolean; suggestions?: readonly string[] };

export function TextField({ label, value, onChange, errorKey, saved, secret = false, maxLength, multiline = false, suggestions = [] }: TextFieldProps) {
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
      <FieldError id={error} errorKey={errorKey} />
    </div>
  );
}

type ErrorKey = { errorKey: MessageKey | undefined };

/** 欄の誤りの文。欄の側が aria-describedby で id を指す。誤りが無ければ何も出さない */
export function FieldError({ id, errorKey }: ErrorKey & { id: string }) {
  const { t } = useI18n();
  return errorKey === undefined ? null : (
    <span className="nd-error" id={id}>
      {t(errorKey)}
    </span>
  );
}

/** 欄と結べない誤りの文（選択の欄や、欄の組の下）。読み上げには role で知らせる。field は、どの欄の誤りかを指す名前 */
export function FieldAlert({ field, errorKey }: ErrorKey & { field?: string }) {
  const { t } = useI18n();
  return errorKey === undefined ? null : (
    <p className="nd-error" role="alert" data-field-error={field}>
      {t(errorKey)}
    </p>
  );
}

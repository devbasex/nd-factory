import { useId } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { useDraft } from "./draft.ts";

// secret は秘密の値（持ち込みのキーなど）の欄で、値を伏せて出し、ブラウザーに覚えさせない
export type TextFieldProps = { label: string; value: string; onChange: (value: string) => void; errorKey?: MessageKey; secret?: boolean };

export function TextField({ label, value, onChange, errorKey, secret = false }: TextFieldProps) {
  const { t } = useI18n();
  useDraft(value);
  const id = useId();
  const error = `${id}-error`;
  return (
    <div className="nd-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        value={value}
        {...(secret ? { type: "password", autoComplete: "off" } : {})}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={errorKey !== undefined}
        aria-describedby={errorKey === undefined ? undefined : error}
      />
      {errorKey === undefined ? null : (
        <span className="nd-error" id={error}>
          {t(errorKey)}
        </span>
      )}
    </div>
  );
}

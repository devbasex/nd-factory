import { type ComponentProps, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Icon } from "./button.tsx";
import { useDraft } from "./draft.ts";

// secret は秘密の値（シークレットの値など）の欄で、値を伏せて出し、ブラウザーに覚えさせない。sending は、その値を送っている間に真。見せていても伏せ直す。
// shown なら、初めから見せて開く（本人の確認の後に入れた今の値など）
// multiline は、改行を含む文（ファイルの中身など）の欄
// saved は保存済みの値で、欄の文が同じなら書きかけに数えない
// suggestions は選べる候補で、候補に無い値も書ける
export type TextFieldProps = { label: string; value: string; onChange: (value: string) => void; errorKey?: MessageKey; saved?: string; secret?: { sending: boolean; shown?: boolean }; maxLength?: number; multiline?: boolean; suggestions?: readonly string[] };

export function TextField({ label, value, onChange, errorKey, saved, secret, maxLength, multiline = false, suggestions = [] }: TextFieldProps) {
  useDraft(value, saved);
  const id = useId();
  const error = `${id}-error`;
  const list = suggestions.length === 0 ? undefined : `${id}-list`;
  const common = { id, maxLength, "aria-invalid": errorKey !== undefined, "aria-describedby": errorKey === undefined ? undefined : error };
  // 綴りの検査は、ブラウザーの設定によって文を外へ送るので、秘密の値では切る
  const unkept = secret === undefined ? {} : { autoComplete: "off", spellCheck: false };
  return (
    <div className="nd-field">
      <label htmlFor={id}>{label}</label>
      {multiline && secret !== undefined ? (
        <SecretArea {...common} {...unkept} rows={6} secretValue={value} onChange={(event) => onChange(event.target.value)} />
      ) : multiline ? (
        <textarea {...common} value={value} rows={6} onChange={(event) => onChange(event.target.value)} />
      ) : secret !== undefined ? (
        <SecretInput {...common} {...unkept} secretValue={value} sending={secret.sending} initiallyShown={secret.shown === true} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input {...common} value={value} list={list} onChange={(event) => onChange(event.target.value)} />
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

// 秘密の値を欄に入れる。value で渡すと、React が値を HTML の属性か中の文にも写すので、欄のプロパティにだけ入れる
function useSecretValue(field: RefObject<HTMLInputElement | HTMLTextAreaElement | null>, value: string): void {
  useLayoutEffect(() => {
    if (field.current !== null && field.current.value !== value) field.current.value = value;
  });
}

function SecretArea({ secretValue, ...area }: ComponentProps<"textarea"> & { secretValue: string }) {
  const field = useRef<HTMLTextAreaElement>(null);
  useSecretValue(field, secretValue);
  return <textarea {...area} ref={field} />;
}

// 伏せた 1 行の欄と、今入力している値を見せる目のボタン。見せているかは、この欄が出ている間だけ持つ
function SecretInput({ sending, initiallyShown, secretValue, ...input }: ComponentProps<"input"> & { sending: boolean; initiallyShown: boolean; secretValue: string }) {
  const { t } = useI18n();
  const field = useRef<HTMLInputElement>(null);
  useSecretValue(field, secretValue);
  const [shown, setShown] = useState(initiallyShown);
  if (sending && shown) setShown(false);
  return (
    <span className="nd-secret-input">
      <input {...input} ref={field} type={shown ? "text" : "password"} />
      {/* 指やマウスで押しても、フォーカスを欄から移さない。スマートフォンのキーボードも閉じない */}
      <button type="button" aria-label={t(shown ? "secretField.hide" : "secretField.show")} aria-controls={input.id} onMouseDown={(event) => event.preventDefault()} onClick={() => setShown(!shown)}>
        <Icon>
          <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6" />
          {shown ? <path d="M4 4l16 16" /> : null}
        </Icon>
      </button>
    </span>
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

import { type ComponentProps, type ReactNode, useId } from "react";
import { useI18n } from "../i18n/context.ts";

export type ButtonProps = ComponentProps<"button"> & {
  // danger は元に戻せない操作だけに使う
  variant?: "primary" | "approve" | "danger" | "normal";
  // つながってから押す操作で、今つながっていないときに真。押せなくして理由を出す
  needsConnection?: boolean;
  // 押した操作の結果を待つ間に真。disabled と違い、押したボタンからキーボードのフォーカスを外さず、押しても何もしない
  busy?: boolean;
};

export function Button({ variant = "normal", needsConnection = false, busy = false, disabled, children, onClick, "aria-describedby": describedBy, ...rest }: ButtonProps) {
  const { t } = useI18n();
  const note = useId();
  // 渡された説明（押す前に読ませる影響など）に、つながっていない理由を重ねる
  const described = [describedBy, needsConnection ? note : undefined].filter((id) => id !== undefined).join(" ");
  return (
    <span className="nd-button-box">
      <button
        type="button"
        {...rest}
        className="nd-button"
        data-variant={variant}
        disabled={disabled === true || needsConnection}
        aria-disabled={busy ? true : undefined}
        onClick={busy ? (event) => event.preventDefault() : onClick}
        aria-describedby={described === "" ? undefined : described}
      >
        {children}
      </button>
      {needsConnection ? (
        <span className="nd-note" id={note}>
          {t("common.needsConnection")}
        </span>
      ) : null}
    </span>
  );
}

/** ボタンと入口の線の絵。意味は隣の文か aria-label で伝えるので、読み上げに出さない */
export function Icon({ children }: { children: ReactNode }) {
  return (
    <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
      {children}
    </svg>
  );
}

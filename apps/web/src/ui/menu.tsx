import { type FocusEvent, type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";

export type MenuProps = {
  // ボタンの中身
  label: ReactNode;
  // ボタンの読み上げの名前。見える文字だけで分かるときは渡さない
  name?: string | undefined;
  className?: string;
  // 開いた中身。close は、選んだ後に閉じてボタンへフォーカスを戻す
  children: (close: () => void) => ReactNode;
};

// 押すと開く小さな面。Escape か、フォーカスが外へ出たときに閉じる
export function Menu({ label, name, className, children }: MenuProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useId();
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // 中のダイアログが受けた Escape では閉じない
    if (event.key !== "Escape" || !open || event.defaultPrevented) return;
    event.preventDefault();
    close();
  };
  const onBlur = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  };
  return (
    <div className={className === undefined ? "nd-menu" : `nd-menu ${className}`} onKeyDown={onKeyDown} onBlur={onBlur}>
      <button ref={button} type="button" className="nd-menu-button" aria-label={name} aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
        {label}
      </button>
      <div id={panel} className="nd-menu-panel" hidden={!open}>
        {open ? children(close) : null}
      </div>
    </div>
  );
}

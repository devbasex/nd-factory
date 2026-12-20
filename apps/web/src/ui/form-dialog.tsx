import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";
import { useI18n } from "../i18n/context.ts";
import { Button } from "./button.tsx";
import { useUnsaved } from "./draft.ts";
import { openModal } from "./open-modal.ts";

// 選ぶ・入力する・読むためのダイアログ。元に戻せない操作を確かめるときは、confirm-dialog.tsx の ConfirmDialog を使う

export type FormDialogProps = {
  open: boolean;
  title: string;
  body: string;
  // 確定のボタンには操作の名前を書く（「OK」にしない）。確定するものの無い、読むだけのダイアログでは、onConfirm と一緒に渡さない
  confirmLabel?: string;
  // 元に戻せない操作なら真。確定のボタンを赤くする。確認の部品だけが渡す
  danger?: boolean;
  // やめるボタンの文言。「キャンセル」では何をやめるのか分からないとき（入力の取り消しの確認など）だけ渡す
  closeLabel?: string;
  // 確定を押せない間（確定の前に出すものを読んでいる、など）だけ真
  confirmDisabled?: boolean;
  onConfirm?: () => void;
  onClose: () => void;
  // 確定の前に書く欄（取り消しの理由など）
  children?: ReactNode;
  // やめると確定のほかに並べる選択肢（見つけたものを開く、など）。やめるの前に置く
  actions?: ReactNode;
};

// 開いたときにフォーカスする入力欄。チェックボックスとラジオは書く欄でないので含めない
const FIELDS = 'input:not([type="checkbox"], [type="radio"]), select, textarea';

export function FormDialog(props: FormDialogProps) {
  return props.open ? <OpenDialog {...props} /> : null;
}

function OpenDialog({ title, body, confirmLabel, danger = false, closeLabel, confirmDisabled = false, onConfirm, onClose, children, actions }: FormDialogProps) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useUnsaved(true);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    openModal(dialog);
    (dialog.querySelector<HTMLElement>(FIELDS) ?? dialog.querySelector<HTMLElement>("button"))?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const targets = [...(ref.current?.querySelectorAll<HTMLElement>('input, select, textarea, button:not(:disabled), [tabindex="0"]') ?? [])];
    const first = targets[0];
    const last = targets.at(-1);
    const [edge, next] = event.shiftKey ? [first, last] : [last, first];
    if (document.activeElement === edge) {
      event.preventDefault();
      next?.focus();
    }
  };

  return (
    <dialog ref={ref} className="nd-dialog" role="dialog" aria-modal="true" aria-labelledby={heading} onKeyDown={onKeyDown}>
      <h2 id={heading}>{title}</h2>
      <p>{body}</p>
      {children}
      <div className="nd-dialog-actions">
        {actions}
        <Button onClick={onClose}>{closeLabel ?? t("common.cancel")}</Button>
        {onConfirm === undefined ? null : (
          <Button variant={danger ? "danger" : "primary"} disabled={confirmDisabled} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        )}
      </div>
    </dialog>
  );
}

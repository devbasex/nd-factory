/** ダイアログを、後ろを操作できない形で開く。showModal の無い環境では open の属性で出す */
export function openModal(dialog: HTMLDialogElement | null): void {
  if (typeof dialog?.showModal === "function") dialog.showModal();
  else dialog?.setAttribute("open", "");
}

import { FormDialog, type FormDialogProps } from "./form-dialog.tsx";

// 操作を確かめるダイアログ。出すのは、操作した人がフロントから 1 人で元に戻せない操作だけにする
// （docs/nd-factory/fewer-actions.md の「仕分けの線」）。使う所は test/confirm-places.test.ts の一覧と照らす

/** 元に戻せない理由 */
type ConfirmReason =
  // 戻すには、ほかの人の操作が要る
  | "needs_others"
  // 失ったものが戻らない
  | "lost"
  // 外へ出したものを取り戻せない
  | "sent"
  // 同じものが 2 つできうる
  | "duplicated";

export function ConfirmDialog({ reason: _reason, ...props }: FormDialogProps & { reason: ConfirmReason }) {
  return <FormDialog {...props} />;
}

/** やめると決めたが、まだ残っている確認。新しく使わない。受け持つ Issue がすべて外したら、この部品も消す */
export function RetiringConfirmDialog(props: FormDialogProps) {
  return <FormDialog {...props} />;
}

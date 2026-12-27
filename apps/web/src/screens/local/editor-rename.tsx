import { renamedEditorPath } from "@nd-factory/core/editor-files";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { FormDialog } from "../../ui/form-dialog.tsx";
import { TextField } from "../../ui/text-field.tsx";
import type { OpenFiles } from "./editor-open-files.ts";
import { fileNameOf } from "./editor-state.ts";

// ファイルの名前を変えるダイアログ（docs/nd-factory/editor-tabs.md の「名前の変更」）。エディターのメニュー・リポジトリのツリーの行の「⋯」・F2 が、どれもこれを開く

type RenameFileDialogProps = {
  open: OpenFiles;
  path: string;
  /** 今は変えられない理由。開いている間に会話が作業中になるか接続が切れることがある */
  block: MessageKey | null;
  onClose: () => void;
};

/** 名前の、拡張子の前までの長さ。`.` で始まるだけの名前（.env など）には拡張子が無い */
const stemLength = (name: string): number => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
};

export function RenameFileDialog({ open, path: shown, block, onClose }: RenameFileDialogProps) {
  const { t } = useI18n();
  // 開いたときの path。変え終えて閉じるまでに、渡される path は新しい名前になる
  const [path] = useState(shown);
  const initial = fileNameOf(path);
  const [name, setName] = useState(initial);
  const [refused, setRefused] = useState<MessageKey | null>(null);
  const [isSending, setSending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  // ダイアログが欄にフォーカスした後に、拡張子の前までを選ぶ
  useEffect(() => form.current?.querySelector("input")?.setSelectionRange(0, stemLength(initial)), [initial]);

  const problem = name !== "" && renamedEditorPath(path, name) === null ? "local.editor.rename.invalid" : refused;
  const isBlocked = block !== null || isSending || name === "" || name === initial || problem === "local.editor.rename.invalid";
  const save = async () => {
    if (isBlocked) return;
    setSending(true);
    const reason = await open.rename(path, name);
    if (reason === null) return onClose();
    setRefused(reason);
    setSending(false);
  };
  return (
    <FormDialog open title={t("local.editor.rename.open")} body={t("local.editor.rename.body")} confirmLabel={t("local.editor.rename.save")} confirmDisabled={isBlocked} onConfirm={() => void save()} onClose={onClose}>
      <form
        ref={form}
        data-part="rename-file"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <TextField
          label={t("local.editor.rename.label")}
          value={name}
          saved={initial}
          onChange={(next) => {
            setName(next);
            setRefused(null);
          }}
          {...(problem === null ? {} : { errorKey: problem })}
        />
      </form>
      {block === null ? null : <p role="status">{t(block)}</p>}
    </FormDialog>
  );
}

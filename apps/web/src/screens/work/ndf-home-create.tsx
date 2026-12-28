import { newPrivateRepositoryUrl } from "@nd-factory/contracts/ndf-home";
import { useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { openExternal } from "../../ui/external-link-dialog.tsx";
import { TextField } from "../../ui/text-field.tsx";

// ndf-home を GitHub で作る欄（docs/nd-factory/mission-work.md の「専用のリポジトリ」）。セットアップ（R18）と設定の「ndf-home」（R14）が使う。
// 押すと、GitHub の新しいリポジトリのページを、名前・private・持ち主（本人のアカウント）を埋めて新しいタブで開く。
// 行き先が決まった GitHub のページなので、外のリンクの確認は出さない。GitHub App に Administration の権限を足さないので、作るのは GitHub のページで人が押す

export type NdfHomeCreateProps = {
  // 埋めておく名前（ndf-home か、空いている ndf-home-<番号>）
  name: string;
  // 開いた後に、作成する名前を渡して呼ぶ（セットアップは、このステップを済んだものにする）
  onOpened?: (name: string) => void;
};

export function NdfHomeCreate({ name: initial, onOpened }: NdfHomeCreateProps) {
  const { t } = useI18n();
  const [name, setName] = useState(initial);
  const trimmed = name.trim();
  const open = () => {
    if (trimmed === "") return;
    openExternal(newPrivateRepositoryUrl(trimmed));
    onOpened?.(trimmed);
  };
  return (
    <div data-part="ndf-home-create">
      <TextField label={t("screens.work.home.name")} value={name} saved={initial} maxLength={100} onChange={setName} />
      <p className="nd-note">{t("screens.work.home.nameNote")}</p>
      <p>
        <Button variant="primary" disabled={trimmed === ""} onClick={open}>
          {t("screens.work.home.create")}
        </Button>
      </p>
    </div>
  );
}

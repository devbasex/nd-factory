import { SESSION_NAME_MAX, shortSessionId } from "@nd-factory/contracts/rows/local";
import { useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// セッションの名前（タイトル）の変更と、短いセッション ID の表示とコピー（docs/nd-factory/detail/local-conversation.md の「名前と短いセッション ID」）。
// 枠の一覧の行の「⋯」と、会話（R17）の見出しが使う。名前はマシンへ指示を送らずに変わるので、止めたセッションとマシンがつながっていないセッションも変えられる

type ContainerRow = ListRow<"session_containers.list">;

/** 名前を変えられるか。削除の途中は変えない */
export const canRename = (container: ContainerRow): boolean => container.state !== "deleting";

/**
 * 短いセッション ID のボタン。押すと S12 の形の文字をコピーする。まだ付いていなければ何も出さない。
 * 見出しは S12 だけを出す。inMenu なら一覧の行の「⋯」の中に置くので、何をコピーするかを文字で出す
 */
export function ShortIdCopy({ container, inMenu = false }: { container: Pick<ContainerRow, "short_id"> | null; inMenu?: boolean }) {
  if (container === null || container.short_id === null) return null;
  const id = shortSessionId(container.short_id);
  return inMenu ? <CopyButton text={id} named labelKey="local.rename.copyShortId" values={{ id }} /> : <CopyButton text={id} shown={id} labelKey="local.rename.copyShortId" values={{ id }} className="nd-short-id" />;
}

type RenameProps<R extends "R2" | "R17"> = {
  client: RouteClient<R>;
  io: ScreenIo;
  container: ContainerRow;
  // 今出している名前。人が決めた名前が無ければ、nd ランタイムの決めたタイトル
  shown: string;
  returnTo: string;
  reload: () => void;
};

/** 名前を変える欄と、「自動に戻す」。自動に戻すのは、人が決めた名前があるときだけ出す */
export function RenameForm<R extends "R2" | "R17">({ client, io, container, shown, returnTo, reload }: RenameProps<R>) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload });
  // 欄の始めの値。書き換えていなければ送らない
  const [initial] = useState(container.name ?? shown);
  const [name, setName] = useState(initial);
  const online = io.online();
  const trimmed = name.trim();
  const ids = { machine_id: container.machine_id, session_id: container.session_id };
  const disabled = action.busy || !canRename(container);
  // 照合できない間の押下を聞くダイアログは、欄の送信に巻き込まないよう form の外に置く
  return (
    <>
      <form
        className="nd-rename"
        data-part="rename"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed === "" || trimmed === initial) return;
          action.run("session_containers.rename", { name: trimmed }, { ids }, "local.rename.saved");
        }}
      >
        <TextField label={t("local.rename.label")} value={name} onChange={setName} saved={initial} maxLength={SESSION_NAME_MAX} />
        <div className="nd-control-buttons">
          <Button type="submit" variant="primary" needsConnection={!online} disabled={disabled || trimmed === "" || trimmed === initial}>
            {t("local.rename.save")}
          </Button>
          {container.name === null ? null : (
            <Button
              type="button"
              data-part="rename-auto"
              needsConnection={!online}
              disabled={disabled}
              onClick={() => action.run("session_containers.rename", { name: null }, { ids }, "local.rename.automatic", () => setName(""))}
            >
              {t("local.rename.auto")}
            </Button>
          )}
        </div>
        <p className="nd-note">{t("local.rename.hint")}</p>
        <ActionNotes action={action} online={online} />
      </form>
      <AskDialog action={action} />
    </>
  );
}

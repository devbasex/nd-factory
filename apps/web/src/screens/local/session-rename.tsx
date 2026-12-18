import { SESSION_NAME_MAX, shortSessionId } from "@nd-factory/contracts/rows/local";
import { useEffect, useRef, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { useDraft } from "../../ui/draft.ts";
import { TextField } from "../../ui/text-field.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// セッションの名前（タイトル）の変更と、短いセッション ID の表示とコピー（docs/nd-factory/detail/local-conversation.md の「名前と短いセッション ID」）。
// 枠の一覧の行の「⋯」と、会話（R17）の見出しの名前が使う。名前はマシンへ指示を送らずに変わるので、止めたセッションとマシンがつながっていないセッションも変えられる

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

// 名前の送信。止めたセッションとマシンがつながっていないセッションも、マシンへ指示を送らずに変わる。done は確定した後に呼ぶ
function useRename<R extends "R2" | "R17">({ client, io, container, returnTo, reload }: Omit<RenameProps<R>, "shown">) {
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload });
  const ids = { machine_id: container.machine_id, session_id: container.session_id };
  return {
    action,
    disabled: action.busy || !canRename(container),
    save: (name: string, done?: () => void) => action.run("session_containers.rename", { name }, { ids }, "local.rename.saved", done),
    automatic: (done: () => void) => action.run("session_containers.rename", { name: null }, { ids }, "local.rename.automatic", done),
  };
}

/** 名前を変える欄と、「自動に戻す」。自動に戻すのは、人が決めた名前があるときだけ出す */
export function RenameForm<R extends "R2" | "R17">({ client, io, container, shown, returnTo, reload }: RenameProps<R>) {
  const { t } = useI18n();
  const { action, disabled, save, automatic } = useRename({ client, io, container, returnTo, reload });
  // 欄の始めの値。書き換えていなければ送らない
  const [initial] = useState(container.name ?? shown);
  const [name, setName] = useState(initial);
  const online = io.online();
  const trimmed = name.trim();
  // 照合できない間の押下を聞くダイアログは、欄の送信に巻き込まないよう form の外に置く
  return (
    <>
      <form
        className="nd-rename"
        data-part="rename"
        onSubmit={(event) => {
          event.preventDefault();
          if (trimmed === "" || trimmed === initial) return;
          save(trimmed);
        }}
      >
        <TextField label={t("local.rename.label")} value={name} onChange={setName} saved={initial} maxLength={SESSION_NAME_MAX} />
        <div className="nd-control-buttons">
          <Button type="submit" variant="primary" needsConnection={!online} disabled={disabled || trimmed === "" || trimmed === initial}>
            {t("local.rename.save")}
          </Button>
          {container.name === null ? null : (
            <Button type="button" data-part="rename-auto" needsConnection={!online} disabled={disabled} onClick={() => automatic(() => setName(""))}>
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

type HeadNameProps = RenameProps<"R17"> & {
  // 見出しに出す名前の文字
  label: string;
};

/**
 * 会話（R17）の見出しの名前。押すと同じ位置・同じ大きさの文字のままその場で欄になり、ボタンは出さない。
 * Enter と欄から外れた時に確定し、Escape で元の名前に戻す。空で確定すると自動の名前に戻す。
 * 確定と取り消しの後は、名前のボタンへフォーカスを戻す。送った結果の文は、欄を閉じた後も見出しに残す
 */
export function HeadName({ client, io, container, shown, returnTo, reload, label }: HeadNameProps) {
  const { t } = useI18n();
  const rename = useRename({ client, io, container, returnTo, reload });
  const [editing, setEditing] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  useEffect(() => {
    if (editing || !returning.current) return;
    returning.current = false;
    button.current?.focus();
  }, [editing]);
  const close = () => {
    returning.current = true;
    setEditing(false);
  };
  return (
    <>
      <h1>
        {editing ? (
          <NameEditor rename={rename} initial={container.name ?? shown} named={container.name !== null} onClose={close} />
        ) : (
          <button ref={button} type="button" className="nd-head-name" data-part="head-name" aria-label={t("local.rename.editOf", { name: label })} onClick={() => setEditing(true)}>
            {label}
          </button>
        )}
      </h1>
      <div className="nd-head-note">
        <ActionNotes action={rename.action} online={io.online()} />
      </div>
      <AskDialog action={rename.action} />
    </>
  );
}

// 見出しの名前の欄。書き換えていないか、名前の無いまま空で確定したら、送らずに閉じる。送って確定しなければ、欄を開いたまま文を出す
function NameEditor({ rename, initial, named, onClose }: { rename: ReturnType<typeof useRename>; initial: string; named: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(initial);
  useDraft(name, initial);
  // 閉じると決めた後に欄から外れても、もう送らない
  const closed = useRef(false);
  // 送った名前。確定しなかった後に欄から外れても、同じ名前を送り直さない（Enter では送り直す）
  const tried = useRef<string | null>(null);
  const finish = () => {
    closed.current = true;
    onClose();
  };
  const commit = (again: boolean) => {
    // 送っている間と、照合できない間の押下を聞いている間は送らない
    if (closed.current || rename.disabled || rename.action.asked !== null) return;
    const trimmed = name.trim();
    if (trimmed === initial || (trimmed === "" && !named)) return finish();
    if (!again && trimmed === tried.current) return;
    tried.current = trimmed;
    if (trimmed === "") rename.automatic(finish);
    else rename.save(trimmed, finish);
  };
  return (
    <input
      className="nd-head-name"
      data-part="rename"
      aria-label={t("local.rename.label")}
      value={name}
      maxLength={SESSION_NAME_MAX}
      enterKeyHint="done"
      // 名前を押して開いたので、すぐ書けるよう欄に移る
      autoFocus
      onChange={(event) => setName(event.target.value)}
      onBlur={() => commit(false)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          commit(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish();
        }
      }}
    />
  );
}

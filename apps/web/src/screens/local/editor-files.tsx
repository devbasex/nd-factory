import { useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { useSessionFiles } from "./editor-connection.ts";
import { FileLabelText, hintedName, useFileLabels } from "./editor-file-label.tsx";
import { closeOpenFile, type FileTab, isRead, lastSeenFile, openFileAt, openFilesOf, type OpenFiles, stopAsking, useOpenFiles } from "./editor-open-files.ts";
import { fileNameOf, saveBlockOf } from "./editor-state.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { containerOfRow, currentConversation } from "./session-list.ts";

// 開いているファイルを、どのタブを見ているかに関わらず支える部品（docs/nd-factory/editor-tabs.md の「書きかけと接続の持ち方」）。
// 枠が 1 度だけ描き、ファイルが 1 つでも開いているセッションの接続を保ち、閉じるときの確認を出す

type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

/** そのセッションの会話が作業中か。会話のタブを閉じていても分かるよう、セッションの一覧の今の会話の状態から引く */
export function useSessionWorking({ machine_id, session_id }: Pick<ContainerRow, "machine_id" | "session_id">): boolean {
  const { rows } = useContext(SessionFeedContext);
  return useMemo(() => currentConversation(rows.map(({ row }) => row), { machine_id, container_id: session_id })?.state?.kind === "working", [rows, machine_id, session_id]);
}

/** ファイルが開いている間、そのセッションの接続を保つ */
function HeldSession({ client, container }: { client: LocalClient; container: ContainerRow }) {
  const { machines } = useContext(SessionFeedContext);
  const { files } = useSessionFiles(client, machines.find((one) => one.machine_id === container.machine_id) ?? null, container);
  const working = useSessionWorking(container);
  useEffect(() => openFilesOf(files).setWorking(working), [files, working]);
  return null;
}

type CloseDialogProps = { file: FileTab; open: OpenFiles; working: boolean; linked: boolean };

/** 保存していない変更のあるファイルを閉じるときの確認。今は保存できなければ、保存して閉じるを押せない形にし、理由を出す */
function CloseDialog({ file, open, working, linked }: CloseDialogProps) {
  const { t } = useI18n();
  const blocked = saveBlockOf({ working, linked, conflicted: file.conflict !== null });
  return (
    <ConfirmDialog
      reason="lost"
      open
      title={t("local.editor.close.title", { name: fileNameOf(file.path) })}
      body={t("local.editor.close.body")}
      closeLabel={t("local.editor.close.cancel")}
      riskyAction={
        <Button
          variant="danger"
          onClick={() => {
            stopAsking();
            open.close(file.path);
          }}
        >
          {t("local.editor.close.discard")}
        </Button>
      }
      confirmLabel={t("local.editor.close.save")}
      confirmDisabled={blocked !== null}
      onConfirm={() => {
        stopAsking();
        void open.saveAndClose(file.path);
      }}
      onClose={stopAsking}
    >
      {blocked === null ? null : (
        <p role="status" data-part="editor-close-blocked">
          {t(blocked)}
        </p>
      )}
    </ConfirmDialog>
  );
}

/** 閉じてよいかを聞いているファイルのダイアログ。聞いている間に作業中になるか接続が切れたら、理由を替える */
function AskingFile({ asked: { file, open, files } }: { asked: NonNullable<ReturnType<typeof openFileAt>> }) {
  useSyncExternalStore(open.subscribe, open.getVersion);
  const working = useSessionWorking(files.place);
  const { linked } = useSyncExternalStore(files.subscribe, files.getState);
  return isRead(file) ? <CloseDialog file={file} open={open} working={working} linked={linked} /> : null;
}

/** 開いているファイルがあるセッションの接続と、閉じるときの確認 */
export function OpenFilesKeeper({ client }: { client: LocalClient }) {
  const { rows, asking } = useOpenFiles();
  const { containers } = useContext(SessionFeedContext);
  const sessions = [...new Set(rows.map(({ session_id }) => session_id))];
  const asked = asking === null ? null : openFileAt(asking);
  return (
    <>
      {sessions.map((session_id) => {
        const { machine_id } = rows.find((row) => row.session_id === session_id)!;
        const container = containerOfRow({ machine_id, container_id: session_id }, containers);
        return container === null ? null : <HeldSession key={session_id} client={client} container={container} />;
      })}
      {asked === null ? null : <AskingFile asked={asked} />}
    </>
  );
}

/** スマートフォンの幅の、題の行。押すと、そのセッションで開いているファイルの一覧を出し、選ぶと替わる。閉じるボタンは、出しているファイルを閉じる */
export function OpenFileTitle({ containerId }: { containerId: string }) {
  const { t } = useI18n();
  const rows = useOpenFiles().rows.filter(({ session_id }) => session_id === containerId);
  const labels = useFileLabels(rows, () => null);
  const current = lastSeenFile(rows, containerId);
  if (current === undefined) return null;
  const label = labels.get(current.id)!;
  return (
    <div className="nd-editor-title">
      <Menu
        label={
          <>
            <FileLabelText label={label} /> <span aria-hidden="true">▾</span>
          </>
        }
      >
        {(done) => (
          <MenuGroup labelKey="local.editor.files">
            {rows.map(({ id, path }) => (
              <MenuItem
                key={id}
                icon={id === current.id ? "use" : "detail"}
                aria-current={id === current.id ? "page" : undefined}
                onSelect={() => {
                  done();
                  openFileAt(id)?.open.show(path);
                }}
              >
                <FileLabelText label={labels.get(id)!} />
              </MenuItem>
            ))}
          </MenuGroup>
        )}
      </Menu>
      <button type="button" className="nd-editor-title-close" aria-label={t("local.editor.close.tab", { name: hintedName(label) })} onClick={() => closeOpenFile(current.id)}>
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

import { type ReactNode, useId, useState } from "react";
import { useNavigate } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { preparingPath } from "./new-session-dialog.tsx";
import { BLOCK_KEYS, machineBlock } from "./new-session.ts";
import { useResume } from "./session-secrets.tsx";

// セッションの停止・再開・削除（docs/nd-factory/detail/local-conversation.md の「停止・再開・削除」）。
// 枠の一覧の行と、会話（R17）の見出しが使う。画面は指示を送るだけで、止める・消すのはマシンの nd ランタイムが行う

type ContainerRow = ListRow<"session_containers.list">;
type MachineRow = ListRow<"machines.list">;
type Unsaved = NonNullable<ContainerRow["unsaved"]>;

export type ControlKind = "stop" | "resume" | "delete";

// 状態ごとに出す操作。停止と削除の途中は、終わるまで何も出さない
const KINDS: Record<ContainerRow["state"], readonly ControlKind[]> = {
  preparing: ["stop", "delete"],
  running: ["stop", "delete"],
  resuming: ["stop", "delete"],
  stopping: [],
  stopped: ["resume", "delete"],
  failed: ["resume", "delete"],
  deleting: [],
};

// 途中であることの文言
const PROGRESS: Partial<Record<ContainerRow["state"], MessageKey>> = {
  preparing: "local.control.progress.preparing",
  resuming: "local.control.progress.preparing",
  stopping: "local.control.progress.stopping",
  deleting: "local.control.progress.deleting",
};

/** 押せない理由の文言。null は押せる。チームでの使用を見るのは再開だけにし、席を外れた後も自分のマシンを片付けられるようにする @internal */
export function controlBlock(kind: ControlKind, { online, machine, teamId }: { online: boolean; machine: MachineRow | null; teamId: string | null }): MessageKey | null {
  if (!online) return "common.needsConnection";
  if (machine === null) return BLOCK_KEYS.offline;
  // NDF の認証の不足では止めない。再開で足りなければ、準備の段階が失敗として出す
  const block = machineBlock(machine, kind === "resume" ? teamId : null, "unknown");
  return block === null ? null : BLOCK_KEYS[block];
}

export type SessionControl = {
  container: ContainerRow;
  kinds: readonly ControlKind[];
  action: SettingsAction;
  // 指示を送った後に行が変わったか。変わったら「指示しました」を出し続けない
  moved: boolean;
  online: boolean;
  // 再開で渡るシークレットを読んでいる間と、渡るものの確かめ
  resuming: boolean;
  resumeDialog: ReactNode;
  block: (kind: ControlKind) => MessageKey | null;
  press: (kind: ControlKind) => void;
  // 開いている確かめのダイアログ。unsaved は、開いたときに見せた数（送るのもこの数にする）
  asking: { kind: "stop" | "delete"; unsaved: Unsaved | null } | null;
  confirm: () => void;
  close: () => void;
};

type ControlSource<R extends "R2" | "R17"> = {
  client: RouteClient<R>;
  io: ScreenIo;
  container: ContainerRow | null;
  machine: MachineRow | null;
  // プロジェクトのチーム。分からなければ null
  teamId: string | null;
  returnTo: string;
  reload: () => void;
};

/** 停止・再開・削除の口。画面から始めたセッションでなければ null */
export function useSessionControl<R extends "R2" | "R17">({ client, io, container, machine, teamId, returnTo, reload }: ControlSource<R>): SessionControl | null {
  const navigate = useNavigate();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload });
  const [asking, setAsking] = useState<SessionControl["asking"]>(null);
  const online = io.online();
  // 指示を送ったときの行の時刻
  const [sentAt, setSentAt] = useState<string | null>(null);
  const ids = { machine_id: container?.machine_id ?? "", session_id: container?.session_id ?? "" };
  // 準備の段階と失敗の直し方は準備の画面が出し、動き始めたら会話へ戻す
  const resume = useResume(client, (values) => action.run("session_containers.resume", values, { ids }, "local.start.started", () => void navigate(preparingPath(ids.machine_id, ids.session_id))));
  if (container === null) return null;

  return {
    container,
    kinds: KINDS[container.state],
    action,
    moved: container.updated_at !== sentAt,
    online,
    resuming: resume.reading,
    resumeDialog: resume.dialog,
    block: (kind) => controlBlock(kind, { online, machine, teamId }),
    press: (kind) => {
      if (kind !== "resume") setAsking({ kind, unsaved: kind === "delete" ? container.unsaved : null });
      else resume.press(container);
    },
    asking,
    confirm: () => {
      if (asking === null) return;
      setAsking(null);
      setSentAt(container.updated_at);
      if (asking.kind === "stop") action.run("session_containers.stop", {}, { ids }, "local.control.stopSent");
      else action.run("session_containers.delete", asking.unsaved === null ? {} : { confirmed: asking.unsaved }, { ids }, "local.control.deleteSent");
    },
    close: () => setAsking(null),
  };
}

/** 操作のボタンと、押せない理由 */
export function ControlButtons({ control, only }: { control: SessionControl; only: readonly ControlKind[] }) {
  const { t } = useI18n();
  const note = useId();
  const kinds = control.kinds.filter((kind) => only.includes(kind));
  if (kinds.length === 0) return null;
  const reasons = [...new Set(kinds.flatMap((kind) => control.block(kind) ?? []))];
  return (
    <div className="nd-control-buttons">
      {kinds.map((kind) => (
        <Button
          key={kind}
          variant={kind === "resume" ? "primary" : "normal"}
          data-control={kind}
          disabled={control.action.busy || control.resuming || control.block(kind) !== null}
          aria-describedby={reasons.length === 0 ? undefined : note}
          onClick={() => control.press(kind)}
        >
          {t(`local.control.${kind}`)}
        </Button>
      ))}
      {reasons.length === 0 ? null : (
        <span className="nd-note" id={note} data-part="control-block">
          {reasons.map((reason) => t(reason)).join(" ・ ")}
        </span>
      )}
    </div>
  );
}

export function UnsavedCounts({ unsaved }: { unsaved: Unsaved }) {
  const { t } = useI18n();
  if (unsaved.unknown) return <>{t("local.control.unsaved.unknown")}</>;
  return <>{t("local.control.unsaved.counts", { changes: String(unsaved.changes), commits: String(unsaved.commits), stashes: String(unsaved.stashes) })}</>;
}

/** 途中であること・失敗の直し方・残っている変更の数・操作の結果と、確かめのダイアログ */
export function ControlNotices({ control }: { control: SessionControl }) {
  const { t } = useI18n();
  const { container, asking, action } = control;
  const progress = PROGRESS[container.state];
  const title = asking === null ? null : asking.kind === "stop" ? "stop" : asking.unsaved === null ? "delete" : "deleteUnsaved";
  return (
    <>
      {progress === undefined ? null : (
        <div data-part="control-progress">
          <WorkingNote label={t(progress)} />
        </div>
      )}
      {container.state === "failed" && container.problem !== null ? (
        <p role="alert" data-part="control-problem">
          {t(reasonKey(container.problem.code))}
        </p>
      ) : null}
      {container.unsaved === null ? null : (
        <p role="status" data-part="control-unsaved">
          {t("local.control.unsaved.kept")} <UnsavedCounts unsaved={container.unsaved} />
        </p>
      )}
      <ActionNotes action={control.moved && action.note?.alert === false ? { ...action, note: null } : action} online={control.online} />
      {title === null ? null : (
        <ConfirmDialog open title={t(`local.control.confirm.${title}.title`)} body={t(`local.control.confirm.${title}.body`)} confirmLabel={t(`local.control.confirm.${title}.action`)} onConfirm={control.confirm} onClose={control.close}>
          {asking === null || asking.unsaved === null ? null : (
            <p data-part="confirm-unsaved">
              <strong>
                <UnsavedCounts unsaved={asking.unsaved} />
              </strong>
            </p>
          )}
        </ConfirmDialog>
      )}
      {control.resumeDialog}
      <AskDialog action={action} />
    </>
  );
}

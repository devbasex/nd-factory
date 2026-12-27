import { useCallback, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { PendingBadge } from "../ui/pending-badge.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { usePendingEntry, withdrawEntry } from "./shared/decision.tsx";
import type { ReadSpec } from "./shared/read.ts";
import type { SettingsAction } from "./shared/settings-action.ts";

// 受け入れ待ちの移管の読み取りと 1 行。1 行はプロジェクトの一覧（R27）が使う

type Transfer = ListRow<"project_transfers.list">;

/** チームへの、受け入れ待ちの移管を読む（プロジェクトの一覧とチームのページ） */
export const incomingTransfersSpec = <R extends "R9" | "R27">(teamId: string, returnTo: string): ReadSpec<R, Transfer[]> => ({
  // どちらのルートもこの操作を持つが、型の引数のままでは絞れない
  reads: [{ op: "project_transfers.list" as Parameters<RouteClient<R>["call"]>[0], item: { team_id: teamId }, pages: "all" }],
  offline: "unreadable",
  returnTo,
  // ダミーは行を絞らないので、このチームへの移管だけを出す
  select: (parts) => ((parts["project_transfers.list"] ?? []) as Transfer[]).filter((r) => r.to_team_id === teamId),
});

const TRANSFER_STATES: Record<Transfer["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  stopping: { tone: "running", key: "screens.team.transferStates.stopping" },
  waiting: { tone: "waiting", key: "screens.team.transferStates.waiting" },
};

type TransferRowProps = { teamId: string; transfer: Transfer; owner: boolean; io: ScreenIo; action: SettingsAction; reload: () => void };

// 受け入れ待ちの割り当ての 1 行。受け入れるは確定待ちの操作で、止め終えた（waiting）移行だけに出す。
// 確定待ちに置くとき、対象のバージョン・移行の ID・受け入れ先のチームの ID を照合の値にする
export function TransferRow({ teamId, transfer, owner, io, action, reload }: TransferRowProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const onRejected = useCallback((reason: string) => action.setNote({ key: reasonKey(reason), alert: true }), [action.setNote]);
  const pending = usePendingEntry(io.device, transfer.transfer_id, reload, onRejected);
  const state = TRANSFER_STATES[transfer.state];
  const accept = () => {
    setOpen(false);
    action.run(
      "project_transfers.accept",
      {},
      {
        ids: { transfer_id: transfer.transfer_id, team_id: teamId },
        check: { version: transfer.version },
        transfer: { teamId, transferId: transfer.transfer_id },
      },
      "screens.team.states.accepted",
    );
  };
  const withdrawPending = () => {
    const device = io.device;
    if (pending === null || device === null) return;
    withdrawEntry(device, pending, () => {
      action.setNote({ key: "screens.decision.states.resultUnknown", alert: false });
      reload();
    });
  };
  return (
    <li className="nd-queue-row" data-transfer={transfer.transfer_id}>
      <span>{transfer.project_name}</span>
      <span className="nd-note">{t("screens.team.items.from", { team: transfer.from_team_name })}</span>
      <StatusBadge tone={state.tone} labelKey={state.key} />
      {!owner || transfer.state !== "waiting" ? null : pending !== null ? (
        <PendingBadge deadline={pending.deadline} onWithdraw={withdrawPending} />
      ) : (
        <Button disabled={action.busy || action.left !== null} onClick={() => setOpen(true)}>
          {t("screens.team.actions.accept")}
        </Button>
      )}
      <ConfirmDialog
        reason="needs_others"
        open={open}
        title={t("screens.team.accept.title")}
        body={t("screens.team.accept.body", { project: transfer.project_name, team: transfer.from_team_name })}
        confirmLabel={t("screens.team.actions.accept")}
        onConfirm={accept}
        onClose={() => setOpen(false)}
      />
    </li>
  );
}

import { useState } from "react";
import type { ListRow } from "../app/operations.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import type { DetachedMachine } from "./shared/machine-detach.tsx";
import type { SettingsAction } from "./shared/settings-action.ts";

// R19 の PC の登録の解除と、無くした・壊れた PC の切り離しの状態と操作。確認のダイアログは me-machines.tsx が出す

type Machine = ListRow<"machines.list">;
export type RemovalKind = "no_longer_used" | "compromised";

export const REMOVAL_KINDS: readonly RemovalKind[] = ["no_longer_used", "compromised"];
const REMOVAL_DEFAULT: RemovalKind = "no_longer_used";
// 登録を解除する 2 つの操作。無くした・壊れた PC の切り離しは、盗難・紛失を選んでおく（同じキーで登録し直せなくする、守る側）
type RemovalOp = "machines.delete" | "machine_detaches.create";
const REMOVALS: Record<RemovalOp, { kind: RemovalKind; title: MessageKey; body: MessageKey; confirm: MessageKey; done: MessageKey }> = {
  "machines.delete": { kind: REMOVAL_DEFAULT, title: "screens.me.machines.removeTitle", body: "screens.me.machines.removeBody", confirm: "screens.me.machines.remove", done: "screens.me.machines.removed" },
  "machine_detaches.create": { kind: "compromised", title: "local.detach.title", body: "local.detach.body", confirm: "local.detach.button", done: "local.detach.done" },
};
const removalOpOf = (op: string | undefined): RemovalOp => (op === "machine_detaches.create" ? op : "machines.delete");

type RemovalOptions = {
  action: SettingsAction;
  // 今の一覧。無ければ null
  machines: readonly Machine[] | null;
  /** 確定した PC を渡す */
  onRemoved: (machineId: string) => void;
};

/** 押してから、理由を選ぶ確認・送信・残った件の送り直し・残りの手順まで */
export function useMachineRemoval({ action, machines, onRemoved }: RemovalOptions) {
  const [removing, setRemoving] = useState<{ op: RemovalOp; machine: Machine } | null>(null);
  // 切り離した PC の残りの手順。閉じるまで出す
  const [detached, setDetached] = useState<DetachedMachine | null>(null);
  // 理由の種類は「使わなくなった」を選んでおく。紛失・盗難は選び直す（fewer-actions.md の M5）
  const [kind, setKind] = useState<RemovalKind>(REMOVAL_DEFAULT);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  // 最後に押した登録解除。残った件があるときの「新しく送る」は、この押下の値を送る
  const [pressed, setPressed] = useState<{ op: RemovalOp; machineId: string; values: Record<string, unknown> } | null>(null);

  const close = () => {
    setRemoving(null);
    setKind(REMOVAL_DEFAULT);
    setReason("");
    setErrors({});
  };
  const start = (op: RemovalOp, target: Machine) => {
    setKind(REMOVALS[op].kind);
    setRemoving({ op, machine: target });
  };
  // 確定したら、切り離しだけ残りの手順を出す。PC は一覧から消えるので、名前は今の一覧から取る
  const showSteps = (item: Record<string, unknown>) => {
    const { machine_id, secret_names } = item;
    onRemoved(String(machine_id));
    if (Array.isArray(secret_names)) setDetached({ name: machines?.find((m) => m.machine_id === machine_id)?.name ?? String(machine_id), secretNames: secret_names.map(String) });
  };
  const remove = () => {
    if (removing === null) return;
    const { op, machine: target } = removing;
    const values = { removal_kind: kind, ...(reason === "" ? {} : { reason }) };
    const invalid = fieldErrorsOf(checkFields(op, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    const machineId = target.machine_id;
    close();
    setPressed({ op, machineId, values });
    action.run(op, values, { ids: { machine_id: machineId } }, REMOVALS[op].done, showSteps);
  };
  const removeAnew = () => {
    if (pressed !== null) action.runAnew(pressed.op, pressed.values, { ids: { machine_id: pressed.machineId } }, REMOVALS[pressed.op].done, showSteps);
  };
  const recheck = () => action.recheckAs(REMOVALS[removalOpOf(action.left?.operation)].done, showSteps);

  return {
    // 確認のダイアログの文言。閉じている間は登録の解除のもの
    removal: REMOVALS[removing?.op ?? "machines.delete"],
    removing,
    form: { kind, reason, errors },
    chooseKind: (next: string) => setKind(REMOVAL_KINDS.find((v) => v === next) ?? REMOVAL_DEFAULT),
    setReason,
    start,
    close,
    remove,
    removeAnew,
    recheck,
    detached,
    closeSteps: () => setDetached(null),
  };
}

export type MachineRemoval = ReturnType<typeof useMachineRemoval>;

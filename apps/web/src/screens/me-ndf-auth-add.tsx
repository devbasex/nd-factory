import { type FormEvent, useEffect, useRef, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { authSetupPath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { TextField } from "../ui/text-field.tsx";
import { accountExists, accountToAdd, connected, type MachineAuths } from "./me-ndf-auth-steps.ts";
import { isUnused, saveUnused } from "./me-ndf-auths.tsx";
import { checkFields } from "./shared/form.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// Claude アカウントを、選んだ PC へまとめて追加する（#927。account-auth.md の「Claude アカウントをまとめて追加する」）の、始める前の入力と、終わった後の結果。
// 許可そのものは、続けて許可（me-ndf-auth-setup.tsx）の部品が 1 台ずつ進める

type FormProps = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  setup: { machines: readonly MachineAuths[]; settled: boolean; reload: () => void };
  onStart: (name: string, machineIds: readonly string[]) => void;
  onClose: () => void;
};

// 名前の誤り。まだ入力していなければ出さない
function nameError(name: string, machines: readonly MachineAuths[]): MessageKey | undefined {
  if (name === "") return undefined;
  if (!checkFields("ndf_auth_logins.create", { kind: "claude", name }).ok) return "settings.authSetup.addInvalid";
  return accountExists(machines.flatMap((m) => m.value ?? []), name) ? "settings.authSetup.addExists" : undefined;
}

export function AddAccountForm({ client, io, setup: { machines, settled, reload }, onStart, onClose }: FormProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: authSetupPath(), failed: "screens.me.failed", reload });
  const [name, setName] = useState("");
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  useUnsaved(excluded.size > 0);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector("input")?.focus(), []);

  const isChosen = ({ machine, value }: MachineAuths) => value !== null && !excluded.has(machine.machine_id);
  const chosen = machines.filter(isChosen);
  const count = chosen.filter(connected).length;
  const error = nameError(name, machines);
  const toggle = (id: string, on: boolean) => setExcluded((before) => new Set(on ? [...before].filter((other) => other !== id) : [...before, id]));
  const start = (event: FormEvent) => {
    event.preventDefault();
    const target = { kind: "claude", name } as const;
    // 印は、許可を始める前にそろえる。後にすると、1 台目の途中で読み直したときに、外した PC へ求め続ける
    const marks = machines.flatMap((m) => (m.value !== null && isUnused(m.value, target) === isChosen(m) ? [{ id: m.machine.machine_id, unused: !isChosen(m) }] : []));
    const save = ([first, ...rest]: typeof marks): void => {
      if (first === undefined) onStart(name, chosen.map((m) => m.machine.machine_id));
      else saveUnused(action, first.id, target, first.unused, () => save(rest));
    };
    save(marks);
  };
  const noteOf = (m: MachineAuths): string | null => {
    if (m.value === null) return t(settled ? reasonKey("unavailable") : "common.loading");
    if (!isChosen(m)) return t("settings.authSetup.addExcluded");
    return connected(m) ? null : t("settings.authSetup.addNotConnected");
  };
  return (
    <form ref={form} data-part="auth-add" onSubmit={start}>
      <h3>{t("settings.machines.auth.addAccount")}</h3>
      <TextField label={t("settings.machines.auth.accountName")} value={name} onChange={setName} {...(error === undefined ? {} : { errorKey: error })} />
      <fieldset className="nd-field">
        <legend>{t("settings.authSetup.addMachines")}</legend>
        {machines.map((m) => {
          const id = m.machine.machine_id;
          const note = noteOf(m);
          return (
            <div key={id} data-machine={id}>
              <label>
                <input type="checkbox" checked={isChosen(m)} disabled={m.value === null || action.busy} onChange={(event) => toggle(id, event.target.checked)} /> {m.machine.name}
              </label>
              {note === null ? null : <p className="nd-note">{note}</p>}
            </div>
          );
        })}
      </fieldset>
      <p role="status" data-part="auth-add-count">
        {count === 0 ? t("settings.authSetup.addNoMachine") : t("settings.authSetup.addCount", { count })}
      </p>
      <ActionNotes action={action} online />
      <div className="nd-auth-actions">
        <Button type="submit" variant="primary" disabled={action.busy || !settled || name === "" || error !== undefined || count === 0}>
          {t("settings.authSetup.addStart")}
        </Button>
        <Button disabled={action.busy} onClick={onClose}>
          {t("common.cancel")}
        </Button>
      </div>
      <AskDialog action={action} />
    </form>
  );
}

// 選んだ PC をすべて回り終えた後の結果。飛ばした PC が残っていれば、理由と続け方を出す
export function AddAccountResult({ name, machines, onAgain, onClose }: { name: string; machines: readonly MachineAuths[]; onAgain: () => void; onClose: () => void }) {
  const { t } = useI18n();
  const left = machines.filter((m) => m.value !== null && accountToAdd(m.value, name).length > 0);
  // 1 台も済んでいなければ、どの PC の足りない認証にも出ないので、追加からやり直してもらう
  const added = accountExists(machines.flatMap((m) => m.value ?? []), name);
  return (
    <section data-part="auth-add-result">
      <p role="status">{t(!added ? "settings.authSetup.addNone" : left.length === 0 ? "settings.authSetup.addComplete" : "settings.authSetup.addLeft", { name })}</p>
      {left.length === 0 ? null : (
        <ul>
          {left.map((m) => (
            <li key={m.machine.machine_id}>{t(connected(m) ? "settings.authSetup.addLeftSkipped" : "settings.authSetup.addLeftNotConnected", { machine: m.machine.name })}</li>
          ))}
        </ul>
      )}
      <div className="nd-auth-actions">
        <Button variant="primary" onClick={onAgain}>
          {t("settings.authSetup.addAnother")}
        </Button>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </div>
    </section>
  );
}

import type { MachineOs } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { CopyButton } from "../../ui/copy-button.tsx";
import { isResting } from "../local/machine-rest.ts";

// 所有PC のターミナルで打つコマンドと、それをどの PC で打つか（#2504）。所有PC が 2 台以上あっても、打つ所を間違えないようにする

type MachineRow = ListRow<"machines.list">;

/** OS の名前の文言 */
export const OS_LABEL: Record<MachineOs, MessageKey> = { macos: "screens.me.setup.os.macos", linux: "screens.me.setup.os.linux", wsl: "screens.me.setup.os.wsl" };

const OS_OF_STORAGE: Record<NonNullable<MachineRow["storage"]>["kind"], MachineOs | null> = {
  docker_desktop_mac: "macos",
  docker_desktop_linux: "linux",
  docker_engine_linux: "linux",
  docker_desktop_wsl: "wsl",
  docker_engine_wsl: "wsl",
  other: null,
};

// マシンの行は OS を持たないので、PC が知らせたストレージの種類から決める。無ければ、macOS にしかないキーの置き場から決め、どちらでも分からなければ null。
// storage は、前の版が端末に残した写しには無い
function osOf({ storage, key_storage }: MachineRow): MachineOs | null {
  return (storage == null ? null : OS_OF_STORAGE[storage.kind]) ?? (key_storage === "secure_enclave" ? "macos" : null);
}

/** コマンドを打つ PC の名前と OS。オフラインなら、そのことも出す */
export function RunOnMachine({ machine }: { machine: MachineRow }) {
  const { t } = useI18n();
  const os = osOf(machine);
  return (
    <div data-part="run-on-machine">
      <p>
        {t("local.runOn.label")} <strong>{os === null ? machine.name : t("local.runOn.withOs", { machine: machine.name, os: t(OS_LABEL[os]) })}</strong>
      </p>
      {machine.state === "offline" && !isResting(machine) ? <p role="note">{t("local.runOn.offline")}</p> : null}
    </div>
  );
}

/** コマンド 1 つと、そのコピーのボタン。長いコマンドは折り返し、最後まで見せる */
export function CommandBlock({ command, copyKey = "copy.command" }: { command: string; copyKey?: MessageKey }) {
  return (
    <>
      <div className="nd-code nd-code-wrap">
        <pre>{command}</pre>
      </div>
      <CopyButton text={command} labelKey={copyKey} />
    </>
  );
}

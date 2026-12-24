import { acceptsScreenInput } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { CopyButton } from "../../ui/copy-button.tsx";

// 開発コンテナの会話への、フロントからの送信と回答（#794。dev-containers.md の「開発コンテナの守り」）。PC で許すまでは、欄の代わりに PC で打つコマンドを出す

type MachineRow = ListRow<"machines.list">;

// nd ランタイムの写しの場所は OS で決まる（docs/operations/nd-runtime-setup.md の 1.1）
const COMMANDS = [
  { os: "screens.me.register.verifyMac", storage: "secure_enclave", command: '"$HOME/Library/Application Support/nd-runtime/nd-runtime.mjs"' },
  { os: "screens.me.register.verifyLinux", storage: "tpm", command: "~/.local/state/nd-runtime/nd-runtime.mjs" },
] as const;

/** 会話への送信と回答を、PC で許していないか。マシンをまだ読めていなければ、許していないとは言わない（サーバーが断る） */
export const isInputRefused = (machine: Pick<MachineRow, "dev_container_input"> | null | undefined, containerId: string): boolean =>
  // 端末に残した古い写しには項目が無い。無ければ、許していないものとする
  machine != null && !acceptsScreenInput(machine, containerId);

/** 許すために PC で打つコマンド。キーの保存先から OS が分かれば、その OS の分だけを出す */
export function DevContainerInputCommands({ machine }: { machine: MachineRow }) {
  const { t } = useI18n();
  const known = COMMANDS.filter(({ storage }) => storage === machine.key_storage);
  return (known.length > 0 ? known : COMMANDS).map(({ os, command }) => {
    const text = `node ${command} dev-containers input on`;
    return (
      <div key={os}>
        <p className="nd-note">{t(os)}</p>
        <div className="nd-scroll nd-code" tabIndex={0}>
          <pre>{text}</pre>
        </div>
        <CopyButton text={text} labelKey="copy.command" />
      </div>
    );
  });
}

/** 入力欄の代わりに出す案内 */
export function DevContainerInputNote({ machine }: { machine: MachineRow }) {
  const { t } = useI18n();
  return (
    <div data-part="dev-container-input">
      <p>{t("local.session.devContainerReadOnly", { machine: machine.name })}</p>
      <DevContainerInputCommands machine={machine} />
    </div>
  );
}

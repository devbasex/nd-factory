import collectorCompose from "@nd-factory/contracts/data/nd-relay-collector.compose.yaml?raw";
import collectorRun from "@nd-factory/contracts/data/nd-relay-collector-run.sh?raw";
import setupScript from "@nd-factory/contracts/data/nd-relay-container-setup.sh?raw";
import devCompose from "@nd-factory/contracts/data/nd-relay-dev.compose.yaml?raw";
import devComposeSetup from "@nd-factory/contracts/data/nd-relay-dev-compose-setup.sh?raw";
import devcontainerRestore from "@nd-factory/contracts/data/nd-relay-devcontainer-restore.sh?raw";
import devcontainerSave from "@nd-factory/contracts/data/nd-relay-devcontainer-save.sh?raw";
import devcontainerJson from "@nd-factory/contracts/data/nd-relay-devcontainer.json?raw";
import logsScript from "@nd-factory/contracts/data/nd-relay-logs.sh?raw";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { TextField } from "../ui/text-field.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// 前の手順（init・register・install・hook-install）で登録する R20 の中身と、R19 の更新の手順（machines.md の「登録とマシンの確認」）

// 登録の手順で打つコマンド。開発コンテナの分は contracts の data から読む（docs/operations/nd-runtime-setup.md の 2 との一致は contracts のテストが見る）
const VERIFY_COMMANDS = [
  { os: "screens.me.register.verifyMac", command: "shasum -a 256 nd-runtime.mjs" },
  { os: "screens.me.register.verifyLinux", command: "sha256sum nd-runtime.mjs" },
] as const;
const INIT_COMMAND = "node nd-runtime.mjs init";
const INSTALL_COMMAND = "node nd-runtime.mjs install";
const HOOK_COMMAND = "node nd-runtime.mjs hook-install";
const CONTAINER_HOOK_COMMANDS = `docker cp nd-runtime.mjs dev:/tmp/nd-runtime.mjs
docker exec --user vscode dev node /tmp/nd-runtime.mjs hook-install`;

/** 発行の結果。token は、受け取れなかったか、画面を読み直して消えていれば null */
type Registered = { token: string | null; command: string };

type Download = ListRow<"machine_downloads.list">;

/** 1 つのコマンドの表示（ラベルとコード）。登録の手順の各所が使う */
export function Command({ label, text }: { label?: string; text: string }) {
  return (
    <>
      {label === undefined ? null : <p>{label}</p>}
      <pre className="nd-command" tabIndex={0}>
        <code>{text}</code>
      </pre>
    </>
  );
}

// 配布物の取得と照合。登録の手順 (1) と更新の手順が使う
function DownloadStep({ download }: { download: Download }) {
  const { t } = useI18n();
  return (
    <>
      <p>{t("screens.me.register.download")}</p>
      <p>
        <a className="nd-link-block" href={download.url} download>
          {download.url}
        </a>
      </p>
      <p>
        SHA-256: <code>{download.sha256}</code>
      </p>
      {VERIFY_COMMANDS.map((v) => (
        <Command key={v.os} label={t(v.os)} text={v.command} />
      ))}
    </>
  );
}

/** 前の手順の段。(1) 配布物と照合 (2) init とフィンガープリント (3) token と register・install と起動の仕方 */
export type LegacyStep = 1 | 2 | 3;

export type LegacyRegisterProps = {
  client: RouteClient<"R20">;
  io: ScreenIo;
  download: Download;
  // 今の段。URL が持つので、読み直しても同じ段から続く
  step: LegacyStep;
  onStep: (step: LegacyStep) => void;
};

// 前の手順の登録。token はこの部品の状態だけが持つ。読み直して消えたら、登録を解除してやり直す案内を出す
export function LegacyRegister({ client, io, download, step, onStep }: LegacyRegisterProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R20"), failed: "screens.me.failed", reload: () => {} });
  const online = io.online();
  const [fingerprint, setFingerprint] = useState("");
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [anew, setAnew] = useState(false);
  const [registered, setRegistered] = useState<Registered>({ token: null, command: "" });

  // 送り直しの成功は token を null で返す
  const onIssued = (item: Record<string, unknown>) => {
    setRegistered({ token: typeof item["token"] === "string" ? item["token"] : null, command: String(item["register_command"] ?? "") });
    onStep(3);
  };
  const issue = (send: SettingsAction["run"]) => {
    const values = { fingerprint: fingerprint.trim(), name: name.trim() };
    const invalid = fieldErrorsOf(checkFields("machines.create", values));
    setErrors(invalid ?? {});
    if (invalid === null) send("machines.create", values, { ids: {} }, "result.confirmed", onIssued);
  };

  let body: ReactNode;
  if (step === 3) body = <RegisterResult registered={registered} />;
  else if (step === 1) {
    body = (
      <>
        <DownloadStep download={download} />
        <Button variant="primary" onClick={() => onStep(2)}>
          {t("screens.me.register.next")}
        </Button>
      </>
    );
  } else {
    body = (
      <>
        <Command label={t("screens.me.register.init")} text={INIT_COMMAND} />
        <TextField label={t("fields.machines_create.fingerprint.label")} value={fingerprint} onChange={setFingerprint} errorKey={errors["fingerprint"]} />
        <TextField label={t("fields.machines_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
        <WriteNotes action={{ ...action, recheck: () => action.recheckAs("result.confirmed", onIssued) }} online={online} onAnew={() => setAnew(true)} />
        {/* 結果の分からない件が残っている間は、「確かめ直す」を主の操作にする */}
        {action.left === null ? (
          <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={() => issue(action.run)}>
            {t("screens.me.register.issue")}
          </Button>
        ) : null}
      </>
    );
  }
  return (
    <div data-step={step}>
      <p className="nd-note">{t("screens.me.register.step", { step })}</p>
      {body}
      <WriteDialogs action={action} anew={anew} onAnew={() => issue(action.runAnew)} onClose={() => setAnew(false)} />
    </div>
  );
}

/** 更新の手順（配布物の取得・照合と install）。R19 の動作環境の項目から開く */
export function UpdateMachineDialog({ client, io, onClose }: { client: RouteClient<"R19">; io: ScreenIo; onClose: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const spec = useMemo(
    (): ReadSpec<"R19", Download[]> => ({
      reads: [{ op: "machine_downloads.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo: routePath("R19"),
      select: (parts) => rowsOf<Download>(parts["machine_downloads.list"]),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  const download = valueOf(read)?.[0];
  useUnsaved(true);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }, []);
  let body: ReactNode;
  if (download !== undefined) {
    body = (
      <>
        <DownloadStep download={download} />
        <Command label={t("screens.me.register.update")} text={INSTALL_COMMAND} />
      </>
    );
  } else if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else body = <p role="alert">{t("screens.me.register.notReady")}</p>;
  return (
    <dialog ref={ref} className="nd-dialog" role="dialog" aria-modal="true" aria-labelledby={heading} onCancel={onClose}>
      <h2 id={heading}>{t("screens.me.register.updateTitle")}</h2>
      {body}
      <div className="nd-dialog-actions">
        <Button onClick={onClose}>{t("common.close")}</Button>
      </div>
    </dialog>
  );
}

function RegisterResult({ registered }: { registered: Registered }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const { token, command } = registered;
  if (token === null) return <p role="alert">{t("screens.me.register.tokenLost")}</p>;
  const copy = () =>
    void navigator.clipboard?.writeText(token).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  return (
    <>
      <p>{t("screens.me.register.token")}</p>
      <p>
        <code data-part="token">{token}</code>
      </p>
      <Button onClick={copy}>{t("screens.me.delegations.copy")}</Button>
      {copied ? (
        <p className="nd-note" role="status">
          {t("screens.me.delegations.copied")}
        </p>
      ) : null}
      <Command label={t("screens.me.register.register")} text={command} />
      <Command label={t("screens.me.register.install")} text={INSTALL_COMMAND} />
      <Command label={t("screens.me.register.hook")} text={HOOK_COMMAND} />
      <Command label={t("screens.me.register.noRelay")} text={t("screens.me.register.noRelayCommand")} />
      <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
      <h3>{t("screens.me.register.containerTitle")}</h3>
      <Command label={t("screens.me.register.collector")} text={collectorRun} />
      <Command label={t("screens.me.register.collectorCompose")} text={collectorCompose} />
      <Command label={t("screens.me.register.devcontainer")} text={devcontainerJson} />
      <Command label={t("screens.me.register.devCompose")} text={devCompose} />
      <Command label={t("screens.me.register.script")} text={setupScript} />
      <Command label={t("screens.me.register.logsScript")} text={logsScript} />
      <p>{t("screens.me.register.stopFirst")}</p>
      <p>{t("screens.me.register.devcontainerSetup")}</p>
      <Command label={t("screens.me.register.devcontainerSave")} text={devcontainerSave} />
      <Command label={t("screens.me.register.devcontainerRestore")} text={devcontainerRestore} />
      <Command label={t("screens.me.register.devComposeSetup")} text={devComposeSetup} />
      <p>{t("screens.me.register.backupHelp")}</p>
      <Command label={t("screens.me.register.containerHook")} text={CONTAINER_HOOK_COMMANDS} />
    </>
  );
}

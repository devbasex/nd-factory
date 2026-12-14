import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "./shared/settings-parts.tsx";

// コマンド 1 つの登録のダイアログ（machines.md の「コマンド 1 つの登録」）。開くと登録コードを作り、OS ごとのコマンドを 1 つ出す。
// マシンが見つかると確認コードを出し、利用者がターミナルで打つ。進みは間隔ごとに読み直し、待っている → 見つかった → 常駐サービス → 動作環境 → 終わり、と自分で進む。
// 登録コード・確認コードは閉じるまでこの部品の状態だけが持つ

type Registration = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "machine_registrations.get" }>>, { ok: true }>["item"];
type Os = "macos" | "linux" | "wsl";
/** 作った結果。閉じたら消す */
type Issued = { machineId: string; confirmCode: string; commands: { macos: string; linux: string } };

// 進みを読み直す間隔（ミリ秒）
const POLL_MS = 2_000;
const OS_LIST: readonly Os[] = ["macos", "linux", "wsl"];
// 登録が閉じて、読み直しを止める段
const CLOSED_STEPS: ReadonlySet<Registration["step"]> = new Set(["expired", "declined", "failed"]);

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

type SetupProps = {
  client: RouteClient<"R19">;
  io: ScreenIo;
  // 前の手順（init・register・install）で登録する
  onLegacy: () => void;
  onClose: () => void;
  // 進みを読み直す間隔（テストが縮める）
  pollMs?: number;
};

export function SetupMachineDialog({ client, io, onLegacy, onClose, pollMs = POLL_MS }: SetupProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload: () => {} });
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [os, setOs] = useState<Os>(() => (/Mac/i.test(globalThis.navigator?.userAgent ?? "") ? "macos" : "linux"));
  const [issued, setIssued] = useState<Issued | null>(null);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }, []);

  // 送り直しの成功はコードを null で返す。出せないので、作り直す案内を出す
  const onIssued = (item: Record<string, unknown>) => {
    const commands = item["commands"] as Issued["commands"] | null;
    const confirmCode = item["confirm_code"];
    if (commands === null || typeof confirmCode !== "string") {
      setLost(true);
      return;
    }
    setLost(false);
    setIssued({ machineId: String(item["machine_id"]), confirmCode, commands });
  };
  const issue = () => {
    setIssued(null);
    action.run("machine_registrations.create", {}, { ids: {} }, "result.confirmed", onIssued);
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    // 開いたときに 1 回だけ作る
    issue();
  }, []);

  let body: ReactNode;
  if (issued !== null) body = <SetupProgress client={client} io={io} issued={issued} os={os} onOs={setOs} onReissue={issue} pollMs={pollMs} />;
  else if (lost) body = <p role="alert">{t("screens.me.setup.lost")}</p>;
  else body = <p className="nd-note">{t("common.loading")}</p>;

  return (
    <>
      <dialog ref={ref} className="nd-dialog" role="dialog" aria-modal="true" aria-labelledby={heading} onCancel={onClose}>
        <h2 id={heading}>{t("screens.me.setup.title")}</h2>
        <ActionNotes action={action} online={io.online()} />
        {body}
        <div className="nd-dialog-actions">
          <Button onClick={onClose}>{t("common.close")}</Button>
          {lost ? (
            <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={issue}>
              {t("screens.me.setup.reissue")}
            </Button>
          ) : null}
          <Button onClick={onLegacy}>{t("screens.me.setup.legacy")}</Button>
        </div>
      </dialog>
      <BlindDialog action={action} />
    </>
  );
}

const OS_LABEL: Record<Os, MessageKey> = { macos: "screens.me.setup.os.macos", linux: "screens.me.setup.os.linux", wsl: "screens.me.setup.os.wsl" };
const OS_HINT: Record<Os, MessageKey> = { macos: "screens.me.setup.osHint.macos", linux: "screens.me.setup.osHint.linux", wsl: "screens.me.setup.osHint.wsl" };
const PREREQ: Record<Os, MessageKey> = { macos: "screens.me.setup.prereq.macos", linux: "screens.me.setup.prereq.linux", wsl: "screens.me.setup.prereq.wsl" };
const DOCKER_FIX: Record<Os, MessageKey> = { macos: "screens.me.setup.dockerFix.macos", linux: "screens.me.setup.dockerFix.linux", wsl: "screens.me.setup.dockerFix.wsl" };

type ProgressProps = { client: RouteClient<"R19">; io: ScreenIo; issued: Issued; os: Os; onOs: (os: Os) => void; onReissue: () => void; pollMs: number };

// 進みを間隔ごとに読み直して、段ごとの表示を出す
function SetupProgress({ client, io, issued, os, onOs, onReissue, pollMs }: ProgressProps) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R19", Registration | null> => ({
      reads: [{ op: "machine_registrations.get", item: { machine_id: issued.machineId } }],
      offline: "unreadable",
      returnTo: routePath("R19"),
      select: (parts) => (parts["machine_registrations.get"] ?? null) as Registration | null,
    }),
    [issued.machineId],
  );
  const read = useScreenRead(spec, client, io);
  const value = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const step = value?.step ?? "waiting";
  const finished = value !== null && value.step === "ready" && value.containers === "ready" && !value.runtime_outdated;
  const polling = !finished && !CLOSED_STEPS.has(step);
  const { reload } = read;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(reload, pollMs);
    return () => clearInterval(timer);
  }, [polling, reload, pollMs]);
  const machineOs: Os = value?.os ?? os;

  if (step === "waiting") {
    return (
      <div data-step="waiting">
        <div role="group" aria-label={t("screens.me.setup.osLabel")}>
          {OS_LIST.map((key) => (
            <Button key={key} aria-pressed={key === os} onClick={() => onOs(key)}>
              {t(OS_LABEL[key])}
            </Button>
          ))}
        </div>
        <p className="nd-note">{t(OS_HINT[os])}</p>
        <p className="nd-note">{t(PREREQ[os])}</p>
        <Command label={t("screens.me.setup.command")} text={os === "macos" ? issued.commands.macos : issued.commands.linux} />
        <p className="nd-note">{t("screens.me.setup.expires")}</p>
        <p role="status">{t("screens.me.setup.waiting")}</p>
        <Button onClick={onReissue}>{t("screens.me.setup.reissue")}</Button>
      </div>
    );
  }
  if (step === "found") {
    return (
      <div data-step="found">
        <p role="status">{t("screens.me.setup.found", { name: value?.name ?? "", os: t(OS_LABEL[machineOs]) })}</p>
        <p>{t("screens.me.setup.typeCode")}</p>
        <p>
          <code data-part="confirm-code">{issued.confirmCode}</code>
        </p>
        <p className="nd-note">{t("screens.me.setup.grants")}</p>
        <p className="nd-note">{t("screens.me.setup.notYours")}</p>
      </div>
    );
  }
  if (CLOSED_STEPS.has(step)) {
    const key: MessageKey = step === "expired" ? "screens.me.setup.expired" : step === "declined" ? "screens.me.setup.declined" : "screens.me.setup.failed";
    return (
      <div data-step={step}>
        <p role="alert">{t(key)}</p>
        <Button variant="primary" onClick={onReissue}>
          {t("screens.me.setup.reissue")}
        </Button>
      </div>
    );
  }
  if (step === "installing" || value === null) {
    return (
      <div data-step="installing">
        <p role="status">{t("screens.me.setup.installing")}</p>
      </div>
    );
  }
  if (finished) {
    return (
      <div data-step="done">
        <p role="status">{t(value.update ? "screens.me.setup.updated" : "screens.me.setup.done", { name: value.name ?? "" })}</p>
        <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
      </div>
    );
  }
  // 動作環境の確認。足りないものの名前と直し方を出し、直ると次の読み直しで終わりへ進む
  return (
    <div data-step="environment">
      <p role="status">{t("screens.me.setup.environment")}</p>
      <ul>
        {value.containers === "ready" ? null : (
          <li>
            <strong>Docker</strong> {t(value.containers === "docker_too_old" ? "screens.me.setup.dockerTooOld" : "screens.me.setup.dockerMissing")} {t(DOCKER_FIX[machineOs])}
          </li>
        )}
        {value.runtime_outdated ? (
          <li>
            <strong>{t("screens.me.setup.runtimeName")}</strong> {t("screens.me.setup.runtimeOutdated")}
          </li>
        ) : null}
      </ul>
    </div>
  );
}

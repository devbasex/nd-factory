import { INPUT_ANSWER_MAX } from "@nd-factory/contracts/rows/local";
import { displayVersion } from "@nd-factory/contracts/version";
import { useContext, useId, useState } from "react";
import { useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatAgo } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { isCutOff } from "../local/machine-notices.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { useTargetName } from "../report/report-dialog.tsx";
import { type ReportTarget, reportTargets } from "../report/report-sessions.ts";
import { readDiagnosis } from "./pc-diagnosis-paste.ts";
import { CommandBlock, osOf } from "./run-on-machine.tsx";
import { useSettingsAction } from "./settings-action.ts";
import { ActionNotes, AskDialog } from "./settings-parts.tsx";

// つながらない PC の診断の案内（docs/nd-factory/pc-diagnosis.md の「フロントの案内」）。PC で打つコマンドを出し、貼り付けた出力を本人のセッションへ渡す

type MachineRow = ListRow<"machines.list">;
type Props = { machine: MachineRow; client: RouteClient<"R19">; io: ScreenIo };

// 状態ディレクトリの場所は OS で決まる。WSL2 は Linux と同じ
const STATE_DIRS = {
  macos: { label: "screens.me.setup.os.macos", dir: "$HOME/Library/Application Support/nd-runtime" },
  linux: { label: "pcDiagnosis.linux", dir: "${XDG_STATE_HOME:-$HOME/.local/state}/nd-runtime" },
} as const satisfies Record<string, { label: MessageKey; dir: string }>;
type CommandOs = keyof typeof STATE_DIRS;
const COMMAND_OSES = Object.keys(STATE_DIRS) as CommandOs[];

function commandOsOf(machine: MachineRow): CommandOs | null {
  const os = osOf(machine);
  return os === "wsl" ? "linux" : os;
}

// 同梱の Node.js へ移れていない PC には、`bin/nd-runtime` が無い
const commandOf = ({ node_switch_problem }: MachineRow, os: CommandOs): string =>
  node_switch_problem == null ? `"${STATE_DIRS[os].dir}/bin/nd-runtime" diagnose` : `node "${STATE_DIRS[os].dir}/nd-runtime.mjs" diagnose`;

// 1 度も受信していない PC は機能を知らせていないが、入れたばかりなので診断を持つ。端末に残した前の写しには項目が無い
const canDiagnose = (machine: MachineRow): boolean => machine.pc_diagnosis === true || machine.last_heartbeat_at === null;

/** 受信が途絶えた PC にだけ出す、「接続できない理由を調べる」の欄 */
export function PcDiagnosis({ machine, client, io }: Props) {
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("pc_diagnosis_guide") === true;
  const title = useId();
  if (!isOn || !isCutOff(machine)) return null;
  return (
    <section className="nd-pc-diagnosis" data-part="pc-diagnosis" aria-labelledby={title}>
      <h3 id={title}>{t("pcDiagnosis.title")}</h3>
      {canDiagnose(machine) ? (
        <ol>
          <CommandStep machine={machine} />
          <ResultStep client={client} io={io} />
        </ol>
      ) : (
        <div data-part="pc-diagnosis-old">
          <p>{machine.runtime_version === null ? t("pcDiagnosis.oldUnknown") : t("pcDiagnosis.old", { version: displayVersion(machine.runtime_version) })}</p>
          <p className="nd-note">{t("pcDiagnosis.oldNames")}</p>
        </div>
      )}
    </section>
  );
}

function CommandStep({ machine }: { machine: MachineRow }) {
  const { t } = useI18n();
  const known = commandOsOf(machine);
  const [picked, setPicked] = useState<CommandOs | null>(null);
  const os = known ?? picked;
  return (
    <li data-step="command">
      <h4>{t("pcDiagnosis.run")}</h4>
      <p className="nd-note">{t("pcDiagnosis.runNote")}</p>
      {known === null ? (
        <div role="group" aria-label={t("pcDiagnosis.os")} className="nd-pc-diagnosis-os">
          {COMMAND_OSES.map((one) => (
            <Button key={one} aria-pressed={picked === one} onClick={() => setPicked(one)}>
              {t(STATE_DIRS[one].label)}
            </Button>
          ))}
        </div>
      ) : null}
      {os === null ? null : <CommandBlock command={commandOf(machine, os)} />}
      <p className="nd-note">{t("pcDiagnosis.notFound")}</p>
    </li>
  );
}

// 会話の本文がまだ届いていないセッションは、後ろに並べる
const lastTalkOf = ({ session }: ReportTarget): number => (session.row.last_chunk_at === null ? 0 : Date.parse(session.row.last_chunk_at));

function ResultStep({ client, io }: Omit<Props, "machine">) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const online = io.online();
  // 最後に会話したものを先に並べ、初めから選んでおく
  const targets = [...reportTargets(feed)].sort((a, b) => lastTalkOf(b) - lastTalkOf(a));
  if (targets.length === 0 && online) {
    if (feed.kind === "loading") return <li className="nd-note" role="status">{t("report.sessionsLoading")}</li>;
    return (
      <li data-step="fix">
        <h4>{t("pcDiagnosis.fix")}</h4>
        <p>{t("pcDiagnosis.fixNote")}</p>
      </li>
    );
  }
  return <SendStep client={client} io={io} targets={targets} />;
}

function SendStep({ client, io, targets }: Omit<Props, "machine"> & { targets: readonly ReportTarget[] }) {
  const { t, now, locale, timeZone } = useI18n();
  const navigate = useNavigate();
  const targetName = useTargetName();
  const online = io.online();
  // 送れなかったときの文は、会話の送信と同じにする
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "local.answer.actionFailed" });
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const field = useId();
  const labelOf = (one: ReportTarget): string => {
    const at = one.session.row.last_chunk_at;
    return at === null ? targetName(one) : t("pcDiagnosis.sessionOption", { name: targetName(one), when: formatAgo(at, now(), { locale, timeZone }) });
  };
  const target = targets.find(({ key }) => key === chosen) ?? targets[0];
  const read = readDiagnosis(text);
  const message = read === null ? null : `${t("pcDiagnosis.lead")}\n\n${read}`;
  const sendable = message !== null && message.length <= INPUT_ANSWER_MAX ? message : null;
  const isUnreadable = text.trim() !== "" && sendable === null;

  const openTalk = () => {
    if (target !== undefined) void navigate(sessionPath(target.session.row));
  };
  const send = () => {
    if (target === undefined || sendable === null) return;
    const { machine_id, container_id, session_id } = target.session.row;
    action.run("local_inputs.create", { question_id: null, answers: [sendable] }, { ids: { machine_id, container_id, session_id } }, "local.message.sent", openTalk);
  };
  return (
    <li data-step="send">
      <h4>{t("pcDiagnosis.pass")}</h4>
      <p className="nd-note">{t("pcDiagnosis.passNote")}</p>
      <div className="nd-field">
        <label htmlFor={`${field}-text`}>{t("pcDiagnosis.paste")}</label>
        <textarea id={`${field}-text`} rows={5} spellCheck={false} value={text} aria-invalid={isUnreadable} aria-describedby={isUnreadable ? `${field}-problem` : undefined} onChange={(event) => setText(event.target.value)} />
      </div>
      {isUnreadable ? (
        <p id={`${field}-problem`} className="nd-error" role="alert">
          {t("pcDiagnosis.unreadable")}
        </p>
      ) : null}
      {sendable === null ? null : (
        <>
          <p className="nd-note">{t("pcDiagnosis.preview")}</p>
          <div className="nd-code nd-code-wrap">
            <pre data-part="pc-diagnosis-preview">{sendable}</pre>
          </div>
        </>
      )}
      {target === undefined ? null : (
        <div className="nd-field">
          <label htmlFor={`${field}-to`}>{t("pcDiagnosis.session")}</label>
          <select id={`${field}-to`} value={target.key} disabled={action.busy} onChange={(event) => setChosen(event.target.value)}>
            {targets.map((one) => (
              <option key={one.key} value={one.key}>
                {labelOf(one)}
              </option>
            ))}
          </select>
        </div>
      )}
      {online ? null : <p className="nd-note">{t("pcDiagnosis.offline")}</p>}
      <ActionNotes action={{ ...action, recheck: () => action.recheckAs("local.message.sent", openTalk) }} online={online} />
      <Button variant="primary" needsConnection={!online} disabled={action.busy || sendable === null || target === undefined} onClick={send}>
        {t("pcDiagnosis.send")}
      </Button>
      <AskDialog action={action} />
    </li>
  );
}

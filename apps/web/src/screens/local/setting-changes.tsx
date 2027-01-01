import { useContext, useEffect, useMemo } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { useMarkedReload } from "../shared/change-marks.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// 開発のセッションの AI が確認なしで変えた設定の行と、本人の「元に戻す」（issues/3877/design.md の「利用者から見た動き」）。会話の末尾に出し、変更の記録が無ければ何も出さない

type Change = ListRow<"setting_changes.list">;
type Value = NonNullable<Change["current"]>;
type Line = { readonly label: string; readonly before: string; readonly after: string };

/** 記録を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;

const branchText = (t: I18n["t"], branch: string | null): string => branch ?? t("local.settingPlans.own.defaultBranch");

/** 変えた項目ごとの、前の値と新しい値 */
function linesOf(t: I18n["t"], { setting }: Change): Line[] {
  if (setting.kind === "project_rename") return [{ label: t("local.settingChanges.name"), before: setting.before.name, after: setting.after.name }];
  const { github_repo: repository, before, after } = setting;
  return [
    ...(before.doc_branch === after.doc_branch ? [] : [{ label: t("local.settingChanges.branch", { repository }), before: branchText(t, before.doc_branch), after: branchText(t, after.doc_branch) }]),
    { label: t("local.settingChanges.folders", { repository }), before: before.doc_paths.join(" "), after: after.doc_paths.join(" ") },
  ];
}

/** 今の値の文。ブランチも変わっていれば添える */
function currentText(t: I18n["t"], current: Value, after: Value): string {
  if ("name" in current) return current.name;
  const folders = current.doc_paths.join(" ");
  return "name" in after || current.doc_branch === after.doc_branch ? folders : `${folders}（${branchText(t, current.doc_branch)}）`;
}

const isSame = (a: Value, b: Value): boolean => {
  if ("name" in a) return "name" in b && a.name === b.name;
  return !("name" in b) && a.doc_branch === b.doc_branch && a.doc_paths.join("\n") === b.doc_paths.join("\n");
};

/** 行にする変更。戻しは、戻した変更の行で分かるので出さない。戻しをさらに戻したものは、新しい変更として出す */
function shownOf(changes: readonly Change[]): Change[] {
  const byId = new Map(changes.map((change) => [change.change_id, change]));
  const isShown = ({ reverts }: Change): boolean => {
    const target = reverts === undefined ? undefined : byId.get(reverts);
    return target === undefined || !isShown(target);
  };
  return changes.filter(isShown);
}

type Props = { readonly client: RouteClient<"R17">; readonly io: ScreenIo; readonly machineId: string; readonly sessionId: string; readonly returnTo: string; /** 出している行が変わったら呼ぶ。会話を末尾まで見ている人に、行の全体を見せるため */ readonly onShown: (key: string) => void };

/** トグルが On のときだけ読む */
export function SettingChanges(props: Props) {
  return useContext(FeatureFlagsContext).get("session_settings") === true ? <ChangeList {...props} /> : null;
}

function ChangeList({ client, io, machineId, sessionId, returnTo, onShown }: Props) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R17", Change[]> => ({
      reads: [{ op: "setting_changes.list", item: { machine_id: machineId, session_id: sessionId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<Change>(parts["setting_changes.list"]),
    }),
    [machineId, sessionId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useMarkedReload(read, { machineId, containerId: sessionId, number: "cards", dueAt: null }, POLL_MS, io);
  const changes = valueOf(read) ?? [];
  const reverted = new Set(changes.map(({ reverts }) => reverts));
  const shown = shownOf(changes);
  const key = shown.map(({ change_id }) => change_id).join(" ");
  useEffect(() => onShown(key), [key, onShown]);
  if (shown.length === 0) return null;
  return (
    <section className="nd-setting-plans" data-part="setting-changes" aria-labelledby="setting-changes-title">
      <h2 id="setting-changes-title">{t("local.settingChanges.title")}</h2>
      <ul>
        {shown.map((change) => (
          <ChangeRow key={change.change_id} client={client} io={io} returnTo={returnTo} change={change} isReverted={reverted.has(change.change_id)} />
        ))}
      </ul>
    </section>
  );
}

function ChangeRow({ client, io, returnTo, change, isReverted }: Pick<Props, "client" | "io" | "returnTo"> & { readonly change: Change; readonly isReverted: boolean }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.settingChanges.failed" });
  const online = io.online();
  const { change_id, current, setting } = change;
  const lines = linesOf(t, change).map((line) => t("local.settingChanges.value", line));
  const canUndo = !isReverted && current !== null && isSame(current, setting.after);
  const onRejected = (reason: string): boolean => {
    if (reason !== "state_mismatch") return false;
    action.setNote({ key: "local.settingChanges.refused", alert: true });
    return true;
  };
  const undo = () => action.run("setting_changes.revert", {}, { ids: { change_id } }, "local.settingChanges.reverted", undefined, onRejected);
  return (
    <li data-change={change_id}>
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      <div className="nd-save-result">
        {/* 戻した後は、読み直した行の文だけを出す */}
        {isReverted ? <p role="status">{t("local.settingChanges.reverted")}</p> : <ActionNotes action={action} online={online} />}
        {isReverted || canUndo ? null : <p className="nd-note">{current === null ? t("local.settingChanges.gone") : t("local.settingChanges.changedLater", { current: currentText(t, current, setting.after) })}</p>}
        {canUndo ? (
          <Button needsConnection={!online} busy={action.busy} aria-label={t("local.settingChanges.undoOf", { change: lines.join("、") })} onClick={undo}>
            {t("local.settingChanges.undo")}
          </Button>
        ) : null}
      </div>
      <AskDialog action={action} />
    </li>
  );
}

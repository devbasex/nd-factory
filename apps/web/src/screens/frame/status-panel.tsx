import { useContext } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Loading } from "../../ui/loading.tsx";
import { ENTRY_PANELS } from "../../ui/panels.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { useTicker } from "../shared/poll.ts";
import { MachineCard } from "../status/machine-card.tsx";
import { useStatusView } from "../status/status-view.ts";
import { EntryPage } from "./entry-page.tsx";

// 「ステータス」パネル（docs/nd-factory/detail/machine-status.md）。640 px 以上のパネルと、640 px 未満のページが同じ中身を描く

/** 値が古くなったかを見直す間隔 */
const REDRAW_MS = 10_000;

/** パネルの中身。本人の所有PC を 1 台 1 枚のカードで並べる。shown はペインの前に出ているか、active はフォーカスのあるパネルか */
export function StatusPanel({ shown, active }: { shown: boolean; active: boolean }) {
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get(ENTRY_PANELS.status) === true;
  const { kind, machines } = useContext(SessionFeedContext);
  const view = useStatusView({ shown, active });
  useTicker(REDRAW_MS, view !== "hidden");
  // トグルを読み終えるまでは、開いていたパネルの場所だけを保ち、測定を頼まない
  if (!isOn || kind === "loading") return <Loading />;
  return (
    <div className="nd-machine-status" data-part="status-panel">
      {machines.map((machine) => (
        <MachineCard key={machine.machine_id} machine={machine} view={view} />
      ))}
      {machines.length > 0 ? null : kind === "ready" ? (
        <p className="nd-machine-status-card" data-state="none">
          {t("machineStatus.none")} <Link to={machineSettingsPath(undefined)}>{t("machineStatus.openMachines")}</Link>
        </p>
      ) : (
        <p className="nd-machine-status-card" data-state="unread">
          {t("machineStatus.listUnread")}
        </p>
      )}
    </div>
  );
}

/** 640 px 未満で、人のマークのメニューから 1 つで開くページ */
export function StatusPage() {
  return (
    <EntryPage kind="status">
      <StatusPanel shown active />
    </EntryPage>
  );
}

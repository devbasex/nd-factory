import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { freeText, hoursOf, type StorageNotice, storageNoticeOf } from "./storage-notice.ts";

// 所有PC のストレージの通知の帯（docs/nd-factory/disk-space.md の「フロント」）。どのページでも本文の上に、知らせのある自分の PC ごとに 1 行を出す。
// PC の名前・空き・理由・利用者にできること 1 つ・「確認した」・「内訳を見る」を並べる。停止と予備タンクが無いは閉じられない

type Machine = ListRow<"machines.list">;

/** 閉じた知らせの印（マシンごと）。段階が上がると印が変わるので、また出す。端末に残して読み込み直しでも出さない */
const DISMISSED_KEY = "nd-storage-dismissed";
function readDismissed(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? "{}");
    return typeof value === "object" && value !== null ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export type StorageBannerProps = {
  readonly machines: readonly Machine[];
  /** 確認の操作を送る（所有PC と同じ操作） */
  readonly client: RouteClient<"R19">;
  /** 通知先があるかを読む */
  readonly targets: RouteClient<"R14">;
  readonly io: ScreenIo;
  /** 確認した後に、マシンの一覧を読み直す */
  readonly reload: () => void;
};

export function StorageBanner({ machines, client, targets, io, reload }: StorageBannerProps) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(readDismissed);
  const notices = machines.map(storageNoticeOf).filter((n): n is StorageNotice => n !== null && dismissed[n.machine.machine_id] !== n.key);
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "storage.failed", reload });
  // 通知先が 1 つも無い利用者には、フロントを開いていなくても届くように追加を勧める。知らせがある間だけ読む
  const [noTargets, setNoTargets] = useState(false);
  const any = notices.length > 0;
  useEffect(() => {
    if (!any || !io.online()) return;
    let live = true;
    void targets.call("notification_targets.list", [{}]).then((reply) => {
      const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
      if (live && first?.ok === true) setNoTargets(first.items.length === 0);
    });
    return () => {
      live = false;
    };
  }, [any, targets, io]);
  if (!any) return null;
  const close = (notice: StorageNotice) => {
    const next = { ...dismissed, [notice.machine.machine_id]: notice.key };
    setDismissed(next);
    try {
      window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    } catch {
      // 残せなければ、このページの間だけ閉じる
    }
  };
  const online = io.online();
  return (
    <div className="nd-banner nd-storage-banner" role="status" data-part="storage-banner">
      {notices.map((notice) => (
        <div key={notice.machine.machine_id} className="nd-storage-line" data-machine={notice.machine.machine_id} data-line={notice.line.kind}>
          <span>{lineText(notice, t)}</span>
          <span>{t(`storage.actions.${notice.action}`)}</span>
          <span className="nd-storage-buttons">
            {acknowledgeable(notice) ? (
              <Button needsConnection={!online} disabled={action.busy} onClick={() => action.run("machine_storage_alerts.acknowledge", {}, { ids: { machine_id: notice.machine.machine_id } }, "storage.acknowledgedDone")}>
                {t("storage.acknowledge")}
              </Button>
            ) : null}
            <Link to={`${routePath("R19")}?${new URLSearchParams({ machine: notice.machine.machine_id, item: "environment" })}`}>{t("storage.details")}</Link>
            {notice.closable ? <Button onClick={() => close(notice)}>{t("common.close")}</Button> : null}
          </span>
        </div>
      ))}
      {noTargets ? (
        <span data-part="storage-no-targets">
          {t("storage.noTargets")} <Link to={`${routePath("R14")}?item=notifications`}>{t("storage.addTarget")}</Link>
        </span>
      ) : null}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </div>
  );
}

const acknowledgeable = (notice: StorageNotice): boolean =>
  (notice.line.kind === "level" || notice.line.kind === "silent") && !notice.line.acknowledged ? true : notice.line.kind === "explained";

type T = ReturnType<typeof useI18n>["t"];

/** 帯の 1 行の文。PC の名前・空き・理由（どの条件で入ったか）・見込み */
function lineText({ machine, line }: StorageNotice, t: T): string {
  const name = machine.name;
  const storage = machine.storage ?? null;
  const free = storage === null ? null : freeText(storage.free_bytes);
  switch (line.kind) {
    case "silent":
      return t("storage.silent", { name, last: free === null ? "" : t("storage.lastFree", { free }) });
    case "explained":
      return t(`storage.explained.${line.cause}`, { name });
    case "recovered":
      return t("storage.recovered", { name, free: free ?? "-" });
    case "level": {
      const parts = [t(`storage.levels.${line.level}`, { name })];
      if (free !== null) parts.push(t("storage.free", { free }));
      const reasons = storage?.reasons ?? [];
      if (reasons.length > 0) parts.push(t("storage.because", { reasons: reasons.map((r) => t(`storage.reasons.${r}`)).join(t("storage.and")) }));
      if (storage?.forecast_seconds != null && storage.forecast_seconds > 0) parts.push(t("storage.forecast", { hours: hoursOf(storage.forecast_seconds) }));
      if (line.acknowledged) parts.push(t("storage.acknowledgedMark"));
      return parts.join(t("storage.join"));
    }
  }
}

import { useState } from "react";
import type { OneItem } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import type { LocalClient } from "./local-session-types.ts";

// 設定を足す Pull Request の様子と、次にすること（docs/nd-factory/first-guide.md の「段の決め方」）。案内の行を知らない部品で、ほかのページからも使える

type Pull = OneItem<"ndf_setting_changes.get">["pulls"][number];

const PULL_POLL_MS = 30_000;

/** 用意の様子。preparing は PC が作っている途中、applied は既定のブランチに入ったが、まだ読み直していない、missing は頼み直しが要る */
const VIEWS = {
  pending: "preparing",
  handed: "preparing",
  open: "open",
  merged: "applied",
  unchanged: "applied",
  closed: "missing",
  conflict: "missing",
  failed: "missing",
  withdrawn: "missing",
  expired: "missing",
} as const satisfies Record<Pull["state"], string>;

type SetupPullProps = { client: LocalClient; machineId: string; repository: string; disabled: boolean; onFill: (text: string) => void };

export function SetupPull({ client, machineId, repository, disabled, onFill }: SetupPullProps) {
  const { t } = useI18n();
  // undefined はまだ読めていない
  const [pull, setPull] = useState<Pull | null>();
  const polling = useForegroundPolling(async (_resumed, signal) => {
    const reply = await client.call("ndf_setting_changes.get", [{ machine_id: machineId } as never]);
    signal.throwIfAborted();
    const first = reply.kind === "response" && reply.result.ok ? (reply.result.results[0] as { ok: boolean; item?: OneItem<"ndf_setting_changes.get"> } | undefined) : undefined;
    if (first?.ok !== true || first.item === undefined) throw new Error("read");
    // 新しい順に並んでいる
    setPull(first.item.pulls.find((one) => one.prepare === true && one.repository.toLowerCase() === repository.toLowerCase()) ?? null);
  }, PULL_POLL_MS);

  if (pull === undefined) return polling.online ? <WorkingNote label={t("local.guide.setup.reading")} /> : <p>{t("local.guide.setup.unread")}</p>;
  const view = pull === null ? "missing" : VIEWS[pull.state];
  return (
    <div data-part="setup-pull" data-pull={view}>
      <p>{t(`local.guide.setup.${view}`)}</p>
      {view === "open" && pull?.number != null ? (
        <p>
          <a className="nd-button" data-variant="primary" href={`https://github.com/${repository}/pull/${pull.number}`} target="_blank" rel="noopener noreferrer">
            {t("local.guide.setup.openPull", { n: String(pull.number) })}
          </a>
        </p>
      ) : null}
      {view === "missing" ? (
        <p>
          <Button variant="primary" disabled={disabled} onClick={() => onFill(t("local.start.suggest.ndfMissing.prompt"))}>
            {t("local.start.suggest.ndfMissing.title")}
          </Button>
        </p>
      ) : null}
    </div>
  );
}

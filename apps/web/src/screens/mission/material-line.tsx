import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { themePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import type { SessionFeed } from "../local/session-feed.ts";
import { containerKey, currentConversation } from "../local/session-list.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { withPanel } from "../local/side-panel.tsx";
import { dayOf, dismissMaterial, type Material, MATERIAL_OFF_KEY, materialCandidates, type MaterialSource, pickMaterial, readMemory, writeMemory } from "./material.ts";
import { visibleQueues } from "./summary.ts";

// 最初のページの「考える材料」の 1 行（docs/nd-factory/mission-work.md の「考える材料」）。選び方は material.ts にある。
// API を呼ばず、書き込みもしない。押せるのは、対象を開くリンクと「今は出さない」だけである

const browserStorage = () => window.localStorage;

export type MaterialLineProps = {
  feed: Pick<SessionFeed, "queues" | "containers" | "teams" | "projects" | "rows">;
  // ndf-home のリポジトリのテーマ。登録していなければ空、まだ読めていなければ null
  themes: MaterialSource["themes"] | null;
  // ndf-home のリポジトリのプロジェクト。登録していなければ null
  workProjectId: string | null;
  now: number;
};

export function MaterialLine({ feed, themes, workProjectId, now }: MaterialLineProps) {
  const { t, timeZone } = useI18n();
  const [off] = useRememberedFlag(MATERIAL_OFF_KEY);
  const [memory, setMemory] = useState(() => readMemory(browserStorage));
  const queues = visibleQueues(feed.queues, feed.containers, feed.teams, feed.projects);
  // (2) が (3) より先なので、キューとテーマのどちらかが読めていない間は選ばない。今日の分を使わないためである
  const picked = off || queues === null || themes === null ? null : pickMaterial(materialCandidates({ queues, containers: feed.containers, projects: feed.projects, themes, now }), memory, dayOf(now, timeZone));
  const next = picked?.memory ?? memory;
  useEffect(() => {
    if (next === memory) return;
    writeMemory(browserStorage, next);
    setMemory(next);
  }, [next, memory]);
  const material = picked?.material ?? null;
  if (material === null) return null;
  const dismiss = () => {
    const after = dismissMaterial(next, material);
    writeMemory(browserStorage, after);
    setMemory(after);
  };
  const to = targetOf(material, feed, workProjectId);
  return (
    <section className="nd-mission-material" aria-label={t("screens.mission.material.title")} data-part="material" data-reason={material.reason}>
      <p>
        {material.reason === "project_idle" ? t("screens.mission.material.projectIdle", { name: material.name }) : t("screens.mission.material.themeIdle", { name: material.name, next: material.next ?? "" })}
        {to === null ? null : (
          <>
            {" "}
            <Link to={to}>{t(material.reason === "project_idle" ? "screens.mission.material.openProject" : "screens.mission.material.openTheme")}</Link>
          </>
        )}{" "}
        <Button onClick={dismiss}>{t("screens.mission.material.dismiss")}</Button>
      </p>
    </section>
  );
}

// 次にすることの入口。プロジェクトは、そのキューのセッションの進捗のパネル。テーマは、テーマのページ
function targetOf(material: Material, feed: MaterialLineProps["feed"], workProjectId: string | null): string | null {
  if (material.reason === "theme_idle") return workProjectId === null ? null : themePath(workProjectId, material.targetId);
  const container = feed.containers.find((c) => containerKey(c) === material.place);
  if (container === undefined) return null;
  const row = currentConversation(
    feed.rows.map((listed) => listed.row),
    { machine_id: container.machine_id, container_id: container.session_id },
  );
  return row === null ? null : `${sessionPath(row)}${withPanel("", { panel: "queue" })}`;
}

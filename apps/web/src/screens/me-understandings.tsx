import { UNDERSTANDING_STAGES, type UnderstandingStage } from "@nd-factory/contracts/values";
import { useMemo } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { ReadList } from "./shared/settings-parts.tsx";

// 設定の「アカウント」の「一般」の、学ぶ支援で話したことの欄（docs/nd-factory/beginner-mode.md の「自分の段を見て戻す欄」）。
// 本人の理解の記録だけを読み、段を戻す。戻した後も「元に戻す」で前の段へ進められるので、確認を出さない。ビギナーモードでだけ出す

type Row = ListRow<"understandings.list">;
type Understanding = Pick<Row, "viewpoint" | "stage">;

const PART = "stage";

type Props = { client: RouteClient<"R14">; io: ScreenIo; returnTo: string };

export function UnderstandingList(props: Props) {
  return useI18n().guideMode === "beginner" ? <Stages {...props} /> : null;
}

function Stages({ client, io, returnTo }: Props) {
  const { t } = useI18n();
  const online = io.online();
  const spec = useMemo(
    (): ReadSpec<"R14", Understanding[]> => ({
      reads: [{ op: "understandings.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<Row>(parts["understandings.list"]).map(({ viewpoint, stage }) => ({ viewpoint, stage })),
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const rows = valueOf(read);
  const save = useInstantSave<Understanding, "R14">(client, io, {
    returnTo,
    read,
    stateOf: (target) => rows?.find(({ viewpoint }) => viewpoint === target),
    versionOf: () => null,
    confirmed: (item, after) => ({ ...after, stage: item["stage"] as UnderstandingStage }),
  });
  const stageName = (stage: UnderstandingStage) => t(`understanding.stages.${stage}`);

  const revert = ({ viewpoint }: Understanding, stage: UnderstandingStage, origin: HTMLElement) =>
    save.press({
      target: viewpoint,
      part: PART,
      origin,
      next: (now) => ({ ...now, stage }),
      call: () => ({ op: "understandings.revert", values: { viewpoint, stage }, ids: {} }),
      landed: (now) => now.stage === stage,
      done: { key: "screens.me.understanding.reverted", params: { stage: stageName(stage) } },
      undo: {
        done: "screens.me.understanding.restored",
        back: (before) => ({ op: "understandings.advance", values: { viewpoint, stage: before.stage }, ids: {} }),
      },
    });

  return (
    <section data-part="understandings" aria-label={t("screens.me.understanding.title")}>
      <h4>{t("screens.me.understanding.title")}</h4>
      <p className="nd-note">{t("screens.me.understanding.help")}</p>
      <ReadList read={read} emptyKey="screens.me.understanding.empty">
        {(items) => (
          <ul className="nd-queue">
            {items.map((item) => {
              const { viewpoint } = item;
              const name = t(`understanding.viewpoints.${viewpoint}`);
              const { stage } = save.shown(viewpoint) ?? item;
              return (
                <li key={viewpoint} data-viewpoint={viewpoint} data-stage={stage} data-save-part={PART}>
                  <span>{t("screens.me.understanding.row", { viewpoint: name, stage: stageName(stage) })}</span>
                  {UNDERSTANDING_STAGES.slice(0, UNDERSTANDING_STAGES.indexOf(stage)).map((to) => (
                    <Button
                      key={to}
                      needsConnection={!online}
                      busy={save.saving(viewpoint, PART)}
                      aria-label={t("screens.me.understanding.revertOf", { viewpoint: name, stage: stageName(to) })}
                      onClick={(event) => revert(item, to, event.currentTarget)}
                    >
                      {t("screens.me.understanding.revert", { stage: stageName(to) })}
                    </Button>
                  ))}
                  <SaveResult save={save} target={viewpoint} part={PART} online={online} />
                </li>
              );
            })}
          </ul>
        )}
      </ReadList>
    </section>
  );
}

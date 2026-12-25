import { type ReactNode, useMemo } from "react";
import { DetailTabContext } from "../../screens/frame/detail-tab.ts";
import { PollingShownContext } from "../../screens/shared/foreground-polling.ts";
import { PlaceContext } from "../../screens/shared/place.tsx";
import { PageTitleContext } from "../top-bar.tsx";
import { type FrameWaitingProps, useDetailGone } from "./frame-waiting.tsx";

type FrameRunProps = Omit<FrameWaitingProps, "onEdit"> & { children: ReactNode };

// 実行の詳細のタブ 1 つの中身。会話のタブから離して描くので、会話のタブを閉じても残る。
// 会話の横に並べて見るので main にはせず、ほかに本文が無い間（owner）だけ、読み飛ばしの行き先と帯を持つ本文にする
export function FrameRun({ place, owner, pointed, titleFree, shown, banner, onTitle, onGone, children }: FrameRunProps) {
  const gone = useDetailGone({ pointed, onTitle, onGone });
  const tab = useMemo(() => ({ named: onTitle, gone }), []);
  return (
    <PlaceContext value={place}>
      <PollingShownContext value={shown}>
        <DetailTabContext value={tab}>
          <PageTitleContext value={owner && titleFree}>
            <div className="nd-body">
              {owner ? banner : null}
              <div role={owner ? "main" : undefined} id={owner ? "main" : undefined} tabIndex={owner ? -1 : undefined}>
                {children}
              </div>
            </div>
          </PageTitleContext>
        </DetailTabContext>
      </PollingShownContext>
    </PlaceContext>
  );
}

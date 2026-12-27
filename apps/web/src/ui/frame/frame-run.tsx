import { DetailTabFrame, type FrameWaitingProps } from "./frame-waiting.tsx";

type FrameRunProps = Omit<FrameWaitingProps, "onEdit">;

// 実行の詳細か受け入れテストの詳細のタブ 1 つの中身。会話のタブから離して描くので、会話のタブを閉じても残る。
// 会話の横に並べて見るので main にはせず、ほかに本文が無い間（owner）だけ、読み飛ばしの行き先と帯を持つ本文にする
export function FrameRun({ owner, titleFree, banner, children, ...tab }: FrameRunProps) {
  return (
    <DetailTabFrame {...tab} isPageTitle={owner && titleFree}>
      <div className="nd-body">
        {owner ? banner : null}
        <div role={owner ? "main" : undefined} id={owner ? "main" : undefined} tabIndex={owner ? -1 : undefined}>
          {children}
        </div>
      </div>
    </DetailTabFrame>
  );
}

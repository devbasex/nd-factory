import { type FormEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import { type DetailTab, DetailTabContext } from "../../screens/frame/detail-tab.ts";
import { PollingShownContext } from "../../screens/shared/foreground-polling.ts";
import { type Place, PlaceContext } from "../../screens/shared/place.tsx";
import { PageTitleContext } from "../top-bar.tsx";
import { FrameBody } from "./frame-body.tsx";

export type FrameWaitingProps = {
  // 詳細のタブが出している場所
  place: Place;
  // 本文の上の帯と、読み飛ばしの行き先を持つか。会話も文書もページも開いていない間に、最後に見た詳細だけ真
  owner: boolean;
  // URL がこの詳細を指すか
  pointed: boolean;
  // 設定のパネルが、ページの題（h1）を持っていないか
  titleFree: boolean;
  // タブが見えているか。見えない間は読み直しを止める
  shown: boolean;
  banner: ReactNode;
  // タブの題が分かった・分からなくなった
  onTitle: (title: string | null) => void;
  // 答えの欄に文字を入れたか、検証依頼の手順に印を付けた。プレビューのタブを固定する
  onEdit: () => void;
  // 開いた行が無いので、タブを外す
  onGone: () => void;
  children: ReactNode;
};

/** 文字を入れる欄か、検証依頼の手順の印か。選択肢を選ぶだけの操作は含めない */
const isEditing = ({ target }: FormEvent): boolean =>
  target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && (target.type === "text" || target.closest(".nd-verify-mark") !== null));

/** 詳細のタブが中身に渡す口（DetailTab）。開いた中身が無いと知らされたら、URL がほかへ移ってからタブを外し、出さないと知らされたら、すぐ外す */
function useDetailTab({ pointed, onTitle, onGone }: Pick<FrameWaitingProps, "pointed" | "onTitle" | "onGone">): DetailTab {
  const [gone, setGone] = useState<"later" | "now" | null>(null);
  // 中身が無いときは、URL が指す間は、理由を読めるように残す
  useEffect(() => {
    if (gone === "now" || (gone === "later" && !pointed)) onGone();
  }, [gone, pointed]);
  // 閉じた後に開き直したとき、前の題を出さない。見られなくなったものの題を残さないためである
  useEffect(() => () => onTitle(null), []);
  return useMemo(() => ({ named: onTitle, gone: () => setGone("later"), close: () => setGone("now") }), []);
}

type DetailTabFrameProps = Pick<FrameWaitingProps, "place" | "pointed" | "shown" | "onTitle" | "onGone" | "children"> & { isPageTitle: boolean };

/** 詳細のタブ 1 つの中身に、場所・読み直してよいか・タブの口・題をページの題（h1）にするかを渡す */
export function DetailTabFrame({ place, pointed, shown, onTitle, onGone, isPageTitle, children }: DetailTabFrameProps) {
  const tab = useDetailTab({ pointed, onTitle, onGone });
  return (
    <PlaceContext value={place}>
      <PollingShownContext value={shown}>
        <DetailTabContext value={tab}>
          <PageTitleContext value={isPageTitle}>{children}</PageTitleContext>
        </DetailTabContext>
      </PollingShownContext>
    </PlaceContext>
  );
}

// 承認待ちの詳細のタブ 1 つの中身。会話の資料（R17 の ?panel=approval など）も、会話のタブから離してここに描く。
// 題は、URL がこの詳細を指すか、ほかに題を持つ会話もページも無い間（詳細だけを開いて /approvals へ移ったとき）にページの題（h1）にする
export function FrameWaiting({ owner, titleFree, banner, onEdit, children, ...tab }: FrameWaitingProps) {
  return (
    <DetailTabFrame {...tab} isPageTitle={tab.pointed || (owner && titleFree)}>
      <div className="nd-slot" onInput={(event) => isEditing(event) && onEdit()}>
        <FrameBody owner={owner} banner={banner}>
          {children}
        </FrameBody>
      </div>
    </DetailTabFrame>
  );
}

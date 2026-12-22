import type { ReactNode } from "react";
import { type Place, PlaceContext } from "../../screens/shared/place.tsx";
import { PageTitleContext } from "../top-bar.tsx";
import { FrameBody } from "./frame-body.tsx";

type FrameWaitingProps = {
  // 問い合わせのパネルが出している場所
  place: Place;
  // 本文の上の帯と、読み飛ばしの行き先を持つか。会話も文書もページも開いていない間だけ真
  owner: boolean;
  // URL が問い合わせのパネルを指すか。指す間だけ、題をページの題（h1）にする
  titled: boolean;
  banner: ReactNode;
  children: ReactNode;
};

// 問い合わせのパネルの中身。会話の資料（R17 の ?panel=approval など）は、その会話の部品が同じ描き先へ描く
export function FrameWaiting({ place, owner, titled, banner, children }: FrameWaitingProps) {
  return (
    <PlaceContext value={place}>
      <PageTitleContext value={titled}>
        <FrameBody owner={owner} banner={banner}>
          {children}
        </FrameBody>
      </PageTitleContext>
    </PlaceContext>
  );
}

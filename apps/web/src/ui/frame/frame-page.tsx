import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { PageTitleContext } from "../top-bar.tsx";
import { FrameBody } from "./frame-body.tsx";

type FramePageProps = {
  host: HTMLElement;
  // 本文の帯と、読み飛ばしの行き先と、ページの題（h1）を持つか。URL が設定かヘルプのパネルを指す間は、そちらが持つ
  owner: boolean;
  // ページの描き先が付いていて、中身を描くか
  drawn: boolean;
  banner: ReactNode;
  children: ReactNode;
};

/** ページのタブの中身を、描き先へ描く */
export function FramePage({ host, owner, drawn, banner, children }: FramePageProps): ReactNode {
  const body = (
    <FrameBody owner={owner} banner={banner}>
      {children}
    </FrameBody>
  );
  return createPortal(<PageTitleContext value={owner}>{drawn ? body : null}</PageTitleContext>, host);
}

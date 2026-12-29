// パネルの配置（640 px 以上。docs/nd-factory/panel-layout.md）では、ページはスクロールせず、本文はパネルの中の欄（styles/panels.css の .nd-panels .nd-body）でスクロールする

/** 本文のパネルの中のスクロールする欄を探す選び方 */
export const PANEL_BODY = ".nd-panels .nd-body";

/**
 * 読んでいた位置。文書の図と画像は後から描かれて高さが変わるので、スクロールの量（top）だけでは同じ所へ戻れない。
 * 文書では、欄の上端にあった本文のまとまり（block 番目）と、上端からの離れ（offset）で覚える。文書が無ければ block は -1 で、top で戻す
 */
export type ReadingPlace = { top: number; block: number; offset: number };

const blocksIn = (body: Element): Element[] => [...body.querySelectorAll(".nd-docs-body > *")];
const edgeOf = (body: Element): number => (body === document.scrollingElement ? 0 : body.getBoundingClientRect().top);

/** スクロールする欄の、今の位置 */
export function placeIn(body: Element): ReadingPlace {
  const edge = edgeOf(body);
  const blocks = blocksIn(body);
  const block = blocks.findIndex((element) => element.getBoundingClientRect().bottom > edge);
  return { top: body.scrollTop, block, offset: (blocks[block]?.getBoundingClientRect().top ?? edge) - edge };
}

/** スクロールする欄を、覚えた位置へ戻す */
export function returnTo({ top, block, offset }: ReadingPlace, body: Element): void {
  const element = blocksIn(body)[block];
  body.scrollTop = element === undefined ? top : body.scrollTop + element.getBoundingClientRect().top - edgeOf(body) - offset;
}

/** 欄で読んでいた所。末尾にいたかも持つ */
export type Reading = { place: ReadingPlace; bottom: boolean };

export const readingIn = (body: Element): Reading => ({ place: placeIn(body), bottom: body.scrollTop + body.clientHeight >= body.scrollHeight - 2 });

/** 欄を、読んでいた所へ戻す。末尾にいたら末尾へ */
export function resumeReading({ place, bottom }: Reading, body: Element): void {
  if (bottom) body.scrollTop = body.scrollHeight;
  else returnTo(place, body);
}

/** 今見えている欄の読んでいた所を覚え、戻す関数を返す。ペインを動かすと欄が DOM から一度外れ、位置が失われる */
export function holdReadings(): () => void {
  const held = [...document.querySelectorAll(PANEL_BODY)].map((body) => ({ body, reading: readingIn(body) }));
  return () => {
    for (const { body, reading } of held) if (body.isConnected) resumeReading(reading, body);
  };
}

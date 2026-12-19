import { afterEach, describe, expect, it } from "vitest";
import { BriefPanel } from "../src/screens/work/brief.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// テーマの画面の「説明の資料にする」（#823。docs/nd-factory/detail/work-repository.md）。値はどれも作り物

afterEach(unmountAll);

function open(ask: ((text: string) => void) | null, busy = false) {
  const { host } = render(<BriefPanel ask={ask} busy={busy} />);
  return { host, reader: host.querySelector<HTMLInputElement>('[data-part="brief"] input')!, draft: buttonNamed(host, "資料の案を頼む")! };
}

describe("説明の資料にする（#823）", () => {
  it("読む人を書くまで頼めず、書いたら、その人に向けた案を相談の会話へ頼む文だけを送る", () => {
    const asked: string[] = [];
    const { reader, draft } = open((text) => asked.push(text));
    expect(draft.disabled).toBe(true);
    typeInto(reader, "  お客様  ");
    expect(draft.disabled).toBe(false);
    click(draft);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("お客様 に向けた説明の資料の案を Markdown で作成");
    // 案は相談の作業場所に書き、ほかの所へ送らせない。文書へは、人が差分を読んで押したときだけ入る
    expect(asked[0]).toContain("theme.md と同じフォルダ");
    expect(asked[0]).toContain("ほかの所へ送ったり置いたりしないでください");
  });

  it("読む人の候補を出す。候補に無い人も書ける", () => {
    const { host } = open(() => {});
    expect([...host.querySelectorAll("datalist option")].map((o) => o.getAttribute("value"))).toEqual(["上司", "チームの人", "お客様", "経営者"]);
  });

  it("会話がまだ開いていないか、頼んでいる間は頼めない", () => {
    const closed = open(null);
    typeInto(closed.reader, "上司");
    expect(closed.draft.disabled).toBe(true);
    unmountAll();
    const busy = open(() => {}, true);
    typeInto(busy.reader, "上司");
    expect(busy.draft.disabled).toBe(true);
  });

  it("nd-factory は資料を人に送らず、写すか GitHub から取ると知らせる", () => {
    const { host } = open(() => {});
    expect(host.querySelector('[data-part="brief-handing"]')?.textContent).toContain("nd-factory は資料を人に送りません");
  });
});

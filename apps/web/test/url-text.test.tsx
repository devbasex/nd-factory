// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, describe, expect, it } from "vitest";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { AskMaterial, AskText } from "../src/screens/shared/ask-material.tsx";
import { RefRepoContext } from "../src/ui/github-ref.tsx";
import { UrlText, urlParts } from "../src/ui/url-text.tsx";
import { render, unmountAll } from "./support/render.tsx";

// Markdown でない文の URL をリンクにする部品と、質問の判断資料での使い方（#2601）。値はどれも作り物

afterEach(unmountAll);

const urls = (text: string) => urlParts(text).flatMap((part) => (typeof part === "string" ? [] : [part.url]));
const pressable = (host: HTMLElement) => [...host.querySelectorAll("button.nd-link-button, a")].map((e) => e.textContent);

describe("文の中の URL の切り出し", () => {
  it.each([
    ["（https://example.com/a.zip）を保存する。", "https://example.com/a.zip"],
    ["https://example.com/a.zip。次へ", "https://example.com/a.zip"],
    ["https://example.com/a、https を使う", "https://example.com/a"],
    ["「https://example.com/a」を開く", "https://example.com/a"],
    ["https://example.com/aを開く", "https://example.com/a"],
    ["(see https://example.com/a.zip).", "https://example.com/a.zip"],
    ["**https://example.com/a**", "https://example.com/a"],
    ["https://example.com/wiki/A_(b) を読む", "https://example.com/wiki/A_(b)"],
    ["https://example.com/a?b=1&c=%E3%81%82#d を開く", "https://example.com/a?b=1&c=%E3%81%82#d"],
  ])("%s", (text, url) => {
    expect(urls(text)).toEqual([url]);
    expect(urlParts(text).map((part) => (typeof part === "string" ? part : part.url)).join("")).toBe(text);
  });

  it.each(["ftp://example.com/a", "javascript:alert(1)", "example.com/a", "xhttps://example.com", "https://", "https://<名前>.example.com"])("%s はリンクにしない", (text) => {
    expect(urls(text)).toEqual([]);
  });
});

describe("URL と参照の出し分け", () => {
  it("GitHub の Issue の URL と番号は今までどおり GitHub へのリンクにし、ほかの URL は、手元のマシンのものも確認を挟んで開くボタンにする（#3491）", () => {
    const text = "https://github.com/acme/api/issues/12 と #3 と https://localhost:8080/a と https://example.com/x?r=acme/api#12";
    const { host } = render(
      <RefRepoContext value={{ repo: "acme/api", redmine: null }}>
        <UrlText text={text} />
      </RefRepoContext>,
    );
    expect(host.textContent).toBe(text);
    expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://github.com/acme/api/issues/12", "https://github.com/acme/api/issues/3"]);
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["https://localhost:8080/a", "https://example.com/x?r=acme/api#12"]);
  });
});

describe("質問の判断資料", () => {
  const SAMPLES = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item);
  const ask = SAMPLES.find((a) => a.gate === "ask" && a.relay === null)!.material!.ask!;
  const [first] = ask.evidence;

  it("質問の文の URL をリンクにし、根拠の場所を含む URL は途中で切らない", () => {
    const url = `https://example.com/blob/${first!.ref}`;
    const { host } = render(<AskText text={`${url} と ${first!.ref} を見る`} ask={ask} />);
    expect(pressable(host)).toEqual([url, first!.ref]);
    expect(host.querySelector("a")?.getAttribute("data-evidence-link")).toBe("0");
  });

  it("選択肢の比較と根拠の説明の URL をリンクにする", () => {
    const linked = {
      ...ask,
      options: ask.options.map((o, i) => ({ ...o, compare: [{ name: "費用", value: `（https://example.com/cost${i}）` }] })),
      evidence: [{ ...first!, note: "https://example.com/note。" }],
    };
    const compare = render(<AskMaterial ask={linked} />, {}, "/?tab=compare");
    expect(pressable(compare.host.querySelector("[data-part='ask-compare']")!)).toEqual(expect.arrayContaining(linked.options.map((_, i) => `https://example.com/cost${i}`)));
    const evidence = render(<AskMaterial ask={linked} />, {}, "/?tab=evidence");
    expect(pressable(evidence.host.querySelector("[data-part='ask-evidence']")!)).toContain("https://example.com/note");
  });

  it("文中の根拠のリンクは、その根拠を開く URL を指し、開くと該当する根拠に印が付いて、フォーカスが移る（#629）", () => {
    const link = render(<AskText text={`${first!.ref} を見る`} ask={ask} />, {}, "/?panel=question").host.querySelector("a[data-evidence-link]");
    expect(link?.getAttribute("href")).toBe("/?panel=question&tab=evidence&ev=0");
    const { host } = render(<AskMaterial ask={ask} />, {}, "/?panel=question&tab=evidence&ev=0");
    const opened = host.querySelector('[data-evidence="0"]')!;
    expect(opened.getAttribute("aria-current")).toBe("true");
    expect(document.activeElement).toBe(opened);
    expect(opened.textContent).toContain(first!.ref);
    expect(host.querySelector('[data-evidence="1"]')?.getAttribute("aria-current")).toBeNull();
  });
});

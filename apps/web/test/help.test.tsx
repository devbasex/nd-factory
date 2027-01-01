import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { Route, Routes, useParams } from "react-router";
import { createI18n } from "../src/i18n/context.ts";
import { HelpScreen } from "../src/screens/help/help.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";

// ヘルプの目次と文書（docs/nd-factory/help.md）。目次と本文は見本で、GitHub から取らない

const NDF = "acme/ndf";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

vi.mock("virtual:nd-help", async () => {
  const { helpTexts } = await import("../src/screens/help/texts.ts");
  const row = (title: string, section: string, path: string, repository?: string) => ({ title, summary: `${title}の説明`, section, path, covers: ["src/**"], ...(repository === undefined ? {} : { repository }) });
  const body = (text: string) => () => Promise.resolve({ default: text, texts: helpTexts(text) });
  const values = (id: string, path: string, audience: string, more: object = {}) => ({ id, path, audience, en: { title: `Title ${id}`, summary: `Summary ${id}` }, ...more });
  return {
    catalog: {
      version: 1,
      include: [],
      documents: [
        row("始め方", "使い方", "docs/operations/start.md"),
        row("設置", "設置と運用", "docs/operations/setup.md"),
        row("NDF の説明", "使い方", "docs/b.md", "acme/ndf"),
        { title: "外の文書", summary: "外の説明", section: "外部の資料", external: true, url: "https://docs.example.com/" },
      ],
    },
    page: {
      version: 1,
      source: { repository: "acme/ndf", commit: "0123456789abcdef0123456789abcdef01234567", tag: "ndf--v1.2.3" },
      sections: [
        { section: "使い方", id: "use", en: "Use" },
        { section: "設置と運用", id: "operate", en: "Operate" },
        { section: "外部の資料", id: "external", en: "External" },
      ],
      documents: [values("start", "docs/operations/start.md", "user", { first: true }), values("setup", "docs/operations/setup.md", "operator"), values("ndf", "docs/b.md", "user", { repository: "acme/ndf" })],
      external: [{ url: "https://docs.example.com/", en: { title: "Outside", summary: "Outside summary" } }],
      excluded: [],
    },
    bodies: {
      start: body(
        [
          "# 文書の中の題",
          "",
          "本文。",
          "",
          "## 準備",
          "",
          "- [同じ文書](#準備)",
          "- [目次の文書](setup.md#手順)",
          `- [別のリポジトリ](https://github.com/acme/ndf/blob/main/docs/b.md)`,
          "- [設計書](../nd-factory/detail/web-ui.md#検索)",
          "- [コード](../../apps/web/a.ts)",
          "",
          "![手順の図](start/1.png)",
          "",
          "![外の図](https://example.com/2.png)",
        ].join("\n"),
      ),
      setup: body("# 設置\n"),
      ndf: body("# NDF\n\n[根のファイル](../AGENTS.md)\n"),
    },
    images: { ":docs/operations/start/1.png": "/assets/1.png" },
  };
});

afterEach(unmountAll);

function Shown() {
  return <HelpScreen documentId={useParams()["documentId"]} exit={null} />;
}
/** 本文は後から読むので、読み終えるまで待つ */
const settled = (host: HTMLElement) => until(() => expect(host.querySelector('[data-state="loading"]')).toBeNull());
const open = async (at: string, locale: "ja" | "en" = "ja") => {
  const { host } = render(
    <Routes>
      <Route path="/help/:documentId?" element={<Shown />} />
    </Routes>,
    createI18n(locale, "UTC", () => NOW),
    at,
  );
  await settled(host);
  return host;
};
const linkOf = (host: HTMLElement, text: string) => [...host.querySelectorAll("a")].find((a) => a.textContent === text)?.getAttribute("href");

describe("目次", () => {
  it("分類の順に、題・説明・どちらの説明か・読む人を並べる。使う人の文書には印を付けない", async () => {
    const host = await open("/help");
    const rows = [...host.querySelectorAll("section")].map((section) => [section.dataset["section"], ...[...section.querySelectorAll("[data-help]")].map((row) => [row.querySelector("b")?.textContent, ...[...row.querySelectorAll(".nd-help-tag")].map((tag) => tag.textContent)])]);
    expect(rows).toEqual([["use", ["始め方", "nd-factory"], ["NDF の説明", "NDF"]], ["operate", ["設置", "nd-factory", "設置・運用する人"]], ["external"]]);
    expect(host.querySelector(".nd-help-first")?.getAttribute("href")).toBe("/help/start");
  });

  it("外部の資料は、別のタブで開く", async () => {
    const link = (await open("/help")).querySelector('[data-section="external"] a');
    expect([link?.getAttribute("href"), link?.getAttribute("target"), link?.getAttribute("rel")]).toEqual(["https://docs.example.com/", "_blank", "noopener noreferrer"]);
  });

  it("英語では、題と説明と分類を英語で出す", async () => {
    const host = await open("/help", "en");
    expect([host.querySelector("h1")?.textContent, host.querySelector("h2")?.textContent, host.querySelector('[data-help="start"] b')?.textContent]).toEqual(["Help", "Use", "Title start"]);
  });

  it("知らない documentId では目次を出し、見つからないと添える。目次だけなら添えない", async () => {
    const host = await open("/help/none");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("この文書は見つかりません");
    expect(host.querySelectorAll("[data-help]")).toHaveLength(3);
    expect((await open("/help")).querySelector('[role="status"]')).toBeNull();
  });
});

describe("文書", () => {
  it("目次の題を 1 つだけ出し、題の下に、どの版の説明かを出す", async () => {
    const own = await open("/help/start");
    expect([...own.querySelectorAll("h1, h2")].map((h) => h.textContent)).toEqual(["始め方", "準備"]);
    expect((await open("/help/ndf")).querySelector("h1 + p")?.textContent).toBe("NDF 1.2.3 の説明");
    expect(own.querySelector("h1 + p")?.textContent).toMatch(/^nd-factory.* の説明$/);
  });

  it("目次にある文書へのリンクは、リポジトリをまたいでもヘルプの中で開き、無いファイルは文書サイトか GitHub の同じコミットで開く", async () => {
    const own = await open("/help/start");
    expect(["同じ文書", "目次の文書", "別のリポジトリ", "設計書", "コード"].map((text) => decodeURIComponent(linkOf(own, text) ?? ""))).toEqual([
      "/help/start#準備",
      "/help/setup#手順",
      "/help/ndf",
      "https://devbasex.github.io/nd-factory/detail/web-ui.html#検索",
      "https://github.com/devbasex/nd-factory/blob/main/apps/web/a.ts",
    ]);
    expect(linkOf(await open("/help/ndf"), "根のファイル")).toBe(`https://github.com/${NDF}/blob/${COMMIT}/AGENTS.md`);
  });

  it("取り込んだ画像だけを出し、外の URL の画像と読み込めない画像は代わりの文にする", async () => {
    const host = await open("/help/start");
    const images = [...host.querySelectorAll("img")];
    expect(images.map((image) => [image.getAttribute("src"), image.alt])).toEqual([["/assets/1.png", "手順の図"]]);
    expect(host.textContent).toContain("外の図");
    expect(host.textContent).not.toContain("手順の図");
    act(() => void images[0]!.dispatchEvent(new Event("error")));
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("手順の図");
  });

  it("英語では、本文が日本語だけであることを添える", async () => {
    expect((await open("/help/start", "en")).textContent).toContain("This guide is available in Japanese only.");
    expect((await open("/help/start")).textContent).not.toContain("日本語だけ");
  });
});

describe("検索", () => {
  const field = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type="search"]')!;
  const found = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-help]")].map((row) => row.dataset["help"]);
  const compose = (input: HTMLInputElement, value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    });

  it("当たりが無ければそう出し、目次へ戻ると語が消えて欄へ戻る", async () => {
    const host = await open("/help");
    typeInto(field(host), "請求書");
    await settled(host);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("「請求書」に当たる文書がありません。別の語か、短い語で試してください。");
    expect(found(host)).toEqual([]);
    click(buttonNamed(host, "目次へ戻る"));
    expect(found(host)).toEqual(["start", "ndf", "setup"]);
    expect([field(host).value, document.activeElement]).toEqual(["", field(host)]);
  });

  it("変換の途中では絞らず、確定したら絞る", async () => {
    const host = await open("/help");
    compose(field(host), "じゅんび");
    expect([field(host).value, found(host)]).toEqual(["じゅんび", ["start", "ndf", "setup"]]);
    compose(field(host), "準備");
    expect(found(host)).toHaveLength(3);
    act(() => void field(host).dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "準備" })));
    await settled(host);
    expect(found(host)).toEqual(["start"]);
    expect(host.querySelector(".nd-help-heading mark")?.textContent).toBe("準備");
  });

  it("英語でも、日本語の本文を探し、件数を英語で出す", async () => {
    const host = await open("/help", "en");
    typeInto(field(host), "準備");
    await settled(host);
    expect([host.querySelector('[role="status"]')?.textContent, host.querySelector("b")?.textContent]).toEqual(["1 guide", "Title start"]);
  });
});

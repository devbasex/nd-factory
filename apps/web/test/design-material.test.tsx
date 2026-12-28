import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { DesignImageContext, type DesignImageLoader, DesignMaterial } from "../src/screens/shared/design-material.tsx";
import { buttonNamed, click, render, unmountAll, until } from "./support/render.tsx";

// 設計の承認の、先に作った設計書とモック（#2697）

const APPROVALS = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((sample) => sample.item);
const DESIGN = APPROVALS.find((a) => a.gate === "design" && a.relay === null)!;
type Rows = NonNullable<NonNullable<Approval["material"]>["designs"]>;
type Known = Extract<Rows[number], { state: "known" }>;
const ROW = DESIGN.material!.designs![0] as Known;

const withRows = (designs: Rows | undefined, over: Partial<Approval> = {}): Approval => ({ ...DESIGN, material: { ...DESIGN.material!, designs }, ...over });
const show = (approval: Approval, load: DesignImageLoader = async () => new Blob(["x"], { type: "image/png" })) =>
  render(
    <DesignImageContext value={load}>
      <DesignMaterial approval={approval} />
    </DesignImageContext>,
  ).host;

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} }));
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe("先に作った設計書とモック", () => {
  it("設計書の章は文書ビューアの見出しへ、モックは承認するコミットの画像を開く", async () => {
    const load = vi.fn<DesignImageLoader>(async () => new Blob(["x"], { type: "image/png" }));
    const host = show(DESIGN, load);
    expect(host.querySelector("h3")?.textContent).toBe("先に作成した設計書と画面モック");
    const link = host.querySelector<HTMLAnchorElement>('[data-designs="chapters"] a')!;
    expect(link.textContent).toBe("docs/design.md「サインイン」");
    const to = new URL(link.getAttribute("href")!, "https://nd.example.com");
    expect([to.pathname, Object.fromEntries(to.searchParams), decodeURIComponent(to.hash)]).toEqual([`/p/${DESIGN.project_id}/docs`, { repo: "acme/web", ref: "pr:34", path: "docs/design.md" }, "#サインイン"]);
    await until(() => expect(host.querySelectorAll('[data-mock="shown"]')).toHaveLength(2));
    expect(load).toHaveBeenCalledWith({ project_id: DESIGN.project_id, repository: "acme/web", commit: "0123456789abcdef0123456789abcdef01234567", path: "docs/mock/login-pc.png", pull_request: 34 });
    click(host.querySelector(".nd-mock"));
    expect(host.querySelector("dialog img")?.getAttribute("alt")).toBe("ログイン・PC");
    click(buttonNamed(host, "閉じる"));
    expect(host.querySelector("dialog")).toBeNull();
  });

  it("片方だけを先に作った Issue は、無い方の欄を出さない。HTML のモックは文書ビューアで開く", () => {
    const html = { ...ROW.mocks[0]!, path: "docs/mock/index.html" };
    const mocksOnly = show(withRows([{ ...ROW, chapters: [], mocks: [html] }]));
    expect(mocksOnly.querySelector("h3")?.textContent).toBe("先に作成した画面モック");
    expect(mocksOnly.querySelector('[data-designs="chapters"]')).toBeNull();
    expect(mocksOnly.querySelector('[data-designs="mocks"] a')?.getAttribute("href")).toContain("path=docs%2Fmock%2Findex.html");
    const chaptersOnly = show(withRows([{ ...ROW, mocks: [] }]));
    expect(chaptersOnly.querySelector("h3")?.textContent).toBe("先に作成した設計書");
    expect(chaptersOnly.querySelector('[data-designs="mocks"]')).toBeNull();
  });

  it("画像を読めなければ、そのことと GitHub で開くリンクを出す", async () => {
    const host = show(DESIGN, () => Promise.reject(new Error("読めない")));
    await until(() => expect(host.querySelectorAll('[data-mock="failed"]')).toHaveLength(2));
    expect(host.querySelector('[data-mock="failed"]')?.textContent).toContain("画像を取得できませんでした");
    expect(host.querySelector('[data-mock="failed"] a')?.getAttribute("href")).toBe(ROW.mocks[0]!.url);
  });

  it("無いことと、取得できなかったことを分けて出す", () => {
    const about = { issue: 12, pr: 34, title: null };
    expect(show(withRows([{ state: "none", ...about, detail: "変えていない" }])).textContent).toContain("なし: 変えていない");
    expect(show(withRows([{ state: "unavailable", ...about, reason: "記録が無い" }])).textContent).toContain("取得できませんでした: 記録が無い");
  });

  it("GitHub のファイルの形でない URL は、リンクにしない", () => {
    const host = show(withRows([{ ...ROW, mocks: [], chapters: [{ ...ROW.chapters[0]!, url: "https://example.com/a.md" }] }]));
    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).toContain("docs/design.md「サインイン」");
  });

  it("項目の無い前の版の資料と、要求の承認・リリースの承認には出さない", () => {
    expect(show(withRows(undefined)).textContent).toBe("");
    for (const gate of ["requirement", "release", "release_pull", "merge"] as const) expect(show(withRows([ROW], { gate })).textContent).toBe("");
  });
});

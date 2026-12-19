import { describe, expect, it } from "vitest";
import { linkParts, type SessionRepo, sessionRepoOf } from "../src/screens/local/session-links.ts";

// 質問のカードの #番号・ファイル名:行 のリンク（#624）。値は作り物だけを使う

const REPO: SessionRepo = { repository: "acme/web-app", commit: "4e1c9a7" };
const ISSUE = (n: number) => `https://github.com/acme/web-app/issues/${n}`;
const links = (text: string, repo: SessionRepo | null = REPO) => linkParts(text, repo).filter((part) => typeof part !== "string");

describe("linkParts", () => {
  it("#番号をそのリポジトリの Issue へのリンクにし、前後の文は残す", () => {
    expect(linkParts("#108 と (#9) を見る", REPO)).toEqual([{ text: "#108", url: ISSUE(108) }, " と (", { text: "#9", url: ISSUE(9) }, ") を見る"]);
  });

  it("番号でない # はリンクにしない", () => {
    for (const text of ["C# で書く", "#abc", "&#123;", "#12a", "# 見出し", "x#1", "a/#1", "##2", "#0"]) expect(links(text), text).toEqual([]);
  });

  it("ファイル名:行 を、そのコミットのファイルの行へのリンクにし、エディターのパネルで開くファイルと行を添える。範囲も受ける", () => {
    expect(links("src/invoice/list.ts:42 と .github/workflows/ci.yml:3-5")).toEqual([
      { text: "src/invoice/list.ts:42", url: "https://github.com/acme/web-app/blob/4e1c9a7/src/invoice/list.ts#L42", file: { path: "src/invoice/list.ts", line: 42 } },
      { text: ".github/workflows/ci.yml:3-5", url: "https://github.com/acme/web-app/blob/4e1c9a7/.github/workflows/ci.yml#L3-L5", file: { path: ".github/workflows/ci.yml", line: 3 } },
    ]);
  });

  it("URL の一部・上の階層・絶対パスの ファイル名:行 はリンクにしない", () => {
    for (const text of ["https://example.com/a.ts:3", "../a.ts:3", "/etc/a.conf:3", "src/../a.ts:3", "a.ts:3:4"]) expect(links(text), text).toEqual([]);
  });

  it("コミットが分からなければ、ファイルだけをリンクにしない", () => {
    expect(links("#1 と a.ts:3", { repository: "acme/web-app", commit: null })).toEqual([{ text: "#1", url: ISSUE(1) }]);
  });

  it("リポジトリが分からなければ、文をそのまま返す", () => {
    expect(linkParts("#1 と a.ts:3", null)).toEqual(["#1 と a.ts:3"]);
  });
});

describe("sessionRepoOf", () => {
  it("持ち主の付いた名前とコミットを取る。名前だけや形の違う値は使わない", () => {
    expect(sessionRepoOf({ schema: 1, workspace: { repository: "acme/web-app", commit: "4e1c9a7" } })).toEqual(REPO);
    expect(sessionRepoOf({ schema: 1, workspace: { repository: "acme/web-app" } })).toEqual({ repository: "acme/web-app", commit: null });
    for (const repository of ["web-app", "acme/web/app", "acme/..", "javascript:alert(1)/x"]) expect(sessionRepoOf({ schema: 1, workspace: { repository } }), repository).toBeNull();
    expect(sessionRepoOf(null)).toBeNull();
  });
});

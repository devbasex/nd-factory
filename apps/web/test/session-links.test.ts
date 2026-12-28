import { describe, expect, it } from "vitest";
import { linkParts, mainRepoOf, type SessionRepo, sessionRepoOf } from "../src/screens/local/session-links.ts";

// 質問のカードの #番号・ファイル名:行 のリンク（#624）。値は作り物だけを使う

const REPO: SessionRepo = { repository: "acme/web-app", commit: "4e1c9a7", redmine: null };
const ISSUE = (n: number) => ({ text: `#${n}`, repo: "acme/web-app", number: n });
/** Claude が主リポジトリにいる会話の質問の文 */
const partsIn = (text: string, repo: SessionRepo | null) => linkParts(text, { repo: repo?.repository ?? null, redmine: repo?.redmine ?? null }, repo);
const links = (text: string, repo: SessionRepo | null = REPO) => partsIn(text, repo).filter((part) => typeof part !== "string");

describe("linkParts", () => {
  it("#番号をそのリポジトリの Issue へのリンクにし、前後の文は残す", () => {
    expect(partsIn("#108 と (#9) を見る", REPO)).toEqual([ISSUE(108), " と (", ISSUE(9), ") を見る"]);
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
    expect(links("#1 と a.ts:3", { repository: "acme/web-app", commit: null, redmine: null })).toEqual([ISSUE(1)]);
  });

  it("リポジトリが分からなければ、文をそのまま返す", () => {
    expect(partsIn("#1 と a.ts:3", null)).toEqual(["#1 と a.ts:3"]);
  });
});

describe("sessionRepoOf", () => {
  it("持ち主の付いた名前とコミットを取る。名前だけや形の違う値は使わない", () => {
    expect(sessionRepoOf({ schema: 1, workspace: { repository: "acme/web-app", commit: "4e1c9a7" } })).toEqual(REPO);
    expect(sessionRepoOf({ schema: 1, workspace: { repository: "acme/web-app" } })).toEqual({ repository: "acme/web-app", commit: null, redmine: null });
    for (const repository of ["web-app", "acme/web/app", "acme/..", "javascript:alert(1)/x"]) expect(sessionRepoOf({ schema: 1, workspace: { repository } }), repository).toBeNull();
    expect(sessionRepoOf(null)).toBeNull();
  });
});

describe("mainRepoOf（会話の #番号 が指す主リポジトリ。#1969）", () => {
  const at = (repository: string) => ({ schema: 1 as const, workspace: { repository, commit: "4e1c9a7" } });

  it("Claude が別のリポジトリのフォルダーへ移っても、先に見た主リポジトリを指し続ける", () => {
    const before = mainRepoOf(at("acme/web-app"), "acme/web-app", null);
    expect(before).toEqual(REPO);
    expect(mainRepoOf(at("acme/api"), "acme/web-app", before)).toEqual(REPO);
    expect(mainRepoOf(null, "acme/web-app", before)).toEqual(REPO);
  });

  it("主リポジトリの管理先をまだ見ていなければ、推測せず null にする", () => {
    expect(mainRepoOf(at("acme/api"), "acme/web-app", null)).toBeNull();
    expect(mainRepoOf(at("acme/api"), "acme/web-app", { ...REPO, repository: "acme/other" })).toBeNull();
  });

  it("コンテナの無い会話では、セッションの状態のリポジトリを指す", () => {
    expect(mainRepoOf(at("acme/api"), null, REPO)?.repository).toBe("acme/api");
    expect(mainRepoOf(null, null, REPO)).toBeNull();
  });
});

describe("管理先が Redmine のリポジトリ（#2359）", () => {
  const TRACKER = { kind: "redmine" as const, url: "https://redmine.example.com/r" };
  const redmineRepo = (url: string | null): SessionRepo => ({ ...REPO, redmine: { url } });

  it("`#R番号`・`redmine#番号`・`R#番号` は Redmine、`owner/name#番号` は GitHub を指し、裸の `#番号` は文字のまま残す。ファイルは今までどおり", () => {
    expect(partsIn("#R1 redmine#2 R#3 acme/api#4 #5 src/a.ts:6", redmineRepo(TRACKER.url))).toEqual([
      { text: "#R1", redmine: { url: TRACKER.url }, number: 1 },
      " ",
      { text: "#R2", redmine: { url: TRACKER.url }, number: 2 },
      " ",
      { text: "#R3", redmine: { url: TRACKER.url }, number: 3 },
      " ",
      { text: "acme/api#4", repo: "acme/api", number: 4 },
      " #5 ",
      { text: "src/a.ts:6", url: "https://github.com/acme/web-app/blob/4e1c9a7/src/a.ts#L6", file: { path: "src/a.ts", line: 6 } },
    ]);
  });

  it("セッションの状態の管理先を取る。送らない前の nd ランタイムでは GitHub とみなす", () => {
    expect(sessionRepoOf({ schema: 1, workspace: { repository: "acme/web-app", tracker: TRACKER } })?.redmine).toMatchObject({ url: TRACKER.url });
    expect(sessionRepoOf({ schema: 1, workspace: { repository: "acme/web-app" } })?.redmine).toBeNull();
    // 管理先が GitHub なら、Redmine の書き方を参照にしない
    expect(partsIn("#R1 redmine#2", REPO)).toEqual(["#R1 redmine#2"]);
  });
});

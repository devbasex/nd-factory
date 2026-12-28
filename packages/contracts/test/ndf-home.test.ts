import { describe, expect, it } from "vitest";
import { freeNdfHomeName, isNdfHomeName, NDF_HOME_NAME, type NdfHomeFound, ndfHomeMarkOf, ndfHomePlan, newPrivateRepositoryUrl } from "../src/ndf-home.ts";

// ndf-home の印と名前の決まり（docs/nd-factory/mission-work.md の「専用のリポジトリ」、#1595）

const MARK = { kind: "ndf-home", version: 1, id: "01935b4e-7c2a-7d10-8f3e-00000000c001", created: "2026-12-20" };
const found = (github_repo: string, over: Partial<NdfHomeFound> = {}): NdfHomeFound => ({ github_repo, mark: "none", empty: false, private: true, ...over });

describe("名前", () => {
  it("初めの名前は ndf-home で、作成のページを名前・private・本人のアカウントを埋めて開く", () => {
    expect(NDF_HOME_NAME).toBe("ndf-home");
    expect(freeNdfHomeName([])).toBe("ndf-home");
    const url = new URL(newPrivateRepositoryUrl(NDF_HOME_NAME));
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/new");
    expect(Object.fromEntries(url.searchParams)).toEqual({ name: "ndf-home", visibility: "private", owner: "@me" });
  });

  it("ndf-home が使われていれば、空いている ndf-home-<番号> の最初を出す。大文字小文字は区別しない", () => {
    expect(freeNdfHomeName(["example-user/NDF-Home"])).toBe("ndf-home-2");
    expect(freeNdfHomeName(["example-user/ndf-home", "example-user/ndf-home-2", "acme/ndf-home-4"])).toBe("ndf-home-3");
  });

  it("ndf-home と ndf-home-<番号> だけを候補の名前とみなす", () => {
    expect(["a/ndf-home", "a/ndf-home-2", "a/NDF-HOME-10"].map(isNdfHomeName)).toEqual([true, true, true]);
    expect(["a/ndf-home-0", "a/ndf-home-x", "a/my-ndf-home", "a/ndf-homes"].map(isNdfHomeName)).toEqual([false, false, false, false]);
  });
});

describe("印", () => {
  it("種類・形の版・ID・作った日だけの印を、今の版・古い版・新しすぎる版に読み分ける", () => {
    expect(ndfHomeMarkOf(JSON.stringify(MARK))).toBe("current");
    expect(ndfHomeMarkOf(JSON.stringify({ ...MARK, version: 2 }))).toBe("newer");
    expect(ndfHomeMarkOf(null)).toBe("none");
  });

  it("知らないキー（秘密やサーバーの名前）を含む印・形の違う印・JSON でない文は、印と認めない", () => {
    expect(ndfHomeMarkOf(JSON.stringify({ ...MARK, token: "example-secret-value" }))).toBe("invalid");
    expect(ndfHomeMarkOf(JSON.stringify({ ...MARK, server: "https://nd.example.com" }))).toBe("invalid");
    expect(ndfHomeMarkOf(JSON.stringify({ ...MARK, kind: "other" }))).toBe("invalid");
    expect(ndfHomeMarkOf(JSON.stringify({ ...MARK, version: 0 }))).toBe("invalid");
    expect(ndfHomeMarkOf("{")).toBe("invalid");
  });
});

describe("作るか、つなぐか", () => {
  it("何も無ければ ndf-home で作る", () => {
    expect(ndfHomePlan([])).toEqual({ kind: "create", name: "ndf-home" });
  });

  it("印のある ndf-home は、新しく作らずにつなぐ（古い版・新しすぎる版も印とみなす）", () => {
    expect(ndfHomePlan([found("example-user/ndf-home", { mark: "current" })])).toEqual({ kind: "connect", github_repo: "example-user/ndf-home" });
    expect(ndfHomePlan([found("example-user/ndf-home"), found("example-user/ndf-home-2", { mark: "newer" })])).toEqual({ kind: "connect", github_repo: "example-user/ndf-home-2" });
    expect(ndfHomePlan([found("example-user/ndf-home", { mark: "old" })])).toMatchObject({ kind: "connect" });
  });

  it("印の無い空の ndf-home は、そのまま使ってよいかを聞く", () => {
    expect(ndfHomePlan([found("example-user/ndf-home", { empty: true })])).toEqual({ kind: "adopt", github_repo: "example-user/ndf-home" });
  });

  it("印の無い、中身のある同じ名前のリポジトリにはつながず（書き込まず）、空いている名前で作る", () => {
    expect(ndfHomePlan([found("example-user/ndf-home")])).toEqual({ kind: "create", name: "ndf-home-2" });
    // 形の違う印は印とみなさない
    expect(ndfHomePlan([found("example-user/ndf-home", { mark: "invalid" })])).toEqual({ kind: "create", name: "ndf-home-2" });
  });

  it("今の ndf-home には、名前の大文字と小文字が違ってもつながず、名前は使われているものとして数える", () => {
    const current = found("Example-User/ndf-home", { mark: "current" });
    expect(ndfHomePlan([current], "example-user/ndf-home")).toEqual({ kind: "create", name: "ndf-home-2" });
    expect(ndfHomePlan([current, found("example-user/ndf-home-2", { mark: "current" })], "example-user/ndf-home")).toEqual({ kind: "connect", github_repo: "example-user/ndf-home-2" });
  });

  it("private でないものは、印があってもつながず、空でも使わない（I38）", () => {
    expect(ndfHomePlan([found("example-user/ndf-home", { mark: "current", private: false })])).toEqual({ kind: "create", name: "ndf-home-2" });
    expect(ndfHomePlan([found("example-user/ndf-home", { empty: true, private: false })])).toEqual({ kind: "create", name: "ndf-home-2" });
  });
});

import { MVV_PREREQUISITE } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { handoverDigest, handoverFindings, hasMvvPrerequisite } from "../src/handover-check.ts";

// 既存のプロジェクトへ渡す前の検査（docs/nd-factory/detail/work-repository.md の「既存のプロジェクトへ伝える」）。値はどれも作り物

const WORK = { workRepository: "acme/notes", paths: ["support/theme.md", "support", "memo/a.md", "."] };
const one = (body: string, title = "請求の問い合わせ") => ({ issues: [{ title, body }], mvv: null });
const kinds = (found: readonly { kind: string }[]) => found.map((f) => f.kind);

describe("handoverFindings", () => {
  it.each([
    ["acme/notes を見る", "work_repository"],
    ["ACME/Notes を見る", "work_repository"],
    ["https://github.com/acme/notes/issues/1", "work_url"],
    ["thm_01890a5d-ac96-774b-bcce-0000000000c1 のテーマ", "theme_id"],
    ["support/theme.md に書いた", "path"],
    ["support/ の下", "path"],
    ["memo/a.md を読む", "path"],
    [`token: ${"ghp_"}${"x".repeat(36)}`, "secret"],
  ])("「%s」は渡せない（%s）", (body, kind) => {
    expect(kinds(handoverFindings(one(body), WORK).blocked)).toContain(kind);
  });

  it("URL の中のリポジトリの名前は、URL として 1 回だけ数える", () => {
    expect(kinds(handoverFindings(one("https://github.com/acme/notes"), WORK).blocked)).toEqual(["work_url"]);
  });

  it("ふつうの語と重なるもの（1 段のフォルダの名前・名前だけのリポジトリ）は止めない", () => {
    const found = handoverFindings(one("support の notes を見直す"), WORK);
    expect(found.blocked).toEqual([]);
    expect(kinds(found.review)).toEqual(["repository_name"]);
  });

  it("金額・割合・メールアドレス・敬称の付いた名前を、人が決めるものに並べる", () => {
    const found = handoverFindings(one("山田さんと Mr. Smith に、¥1,200 と 120万円 と $30 と 15% と 3割 を ops@example.com で伝える"), WORK);
    expect(found.blocked).toEqual([]);
    expect(found.review.map((f) => [f.kind, f.text])).toEqual(
      expect.arrayContaining([
        ["honorific", "山田さん"],
        ["honorific", "Mr. Smith"],
        ["amount", "¥1,200"],
        ["amount", "120万円"],
        ["amount", "$30"],
        ["ratio", "15%"],
        ["ratio", "3割"],
        ["email", "ops@example.com"],
      ]),
    );
  });

  it.each(["フロントの仕様を直す", "前と同様に動く", "多様な端末で見る", "氏名の欄を足す"])("「%s」は、名前として並べない", (body) => {
    expect(handoverFindings(one(body), WORK).review).toEqual([]);
  });

  it.each(["山田様", "佐藤さん", "鈴木部長"])("「%s」は、名前でない語と同じ文にあっても並べる", (name) => {
    expect(handoverFindings(one(`仕様と氏名は、${name}に聞く`), WORK).review).toEqual([{ kind: "honorific", at: 0, text: name }]);
  });

  it("名前でない語が隣にあっても、ほかの種類の結果は変わらない", () => {
    const found = handoverFindings(one("仕様15%、同様に¥1,200、氏名ops@example.com、多様なnotes"), WORK);
    expect(found.review.map((f) => [f.kind, f.text])).toEqual([
      ["repository_name", "notes"],
      ["amount", "¥1,200"],
      ["ratio", "15%"],
      ["email", "ops@example.com"],
    ]);
  });

  it("どの文で見つけたかを返し、方針の見直しの Issue は -1", () => {
    const found = handoverFindings({ issues: [{ title: "a", body: "b" }, { title: "c", body: "acme/notes" }], mvv: { title: "見直し", body: "acme/notes" } }, WORK);
    expect(found.blocked.map((f) => f.at)).toEqual([-1, 1]);
  });
});

describe("hasMvvPrerequisite", () => {
  it("見直しを頼むなら、ほかの本文が前提の行で終わり、番号の置き場は 1 つだけ", () => {
    const mvv = { title: "見直し", body: "Value" };
    expect(hasMvvPrerequisite({ issues: [{ title: "a", body: `b${MVV_PREREQUISITE}` }], mvv })).toBe(true);
    expect(hasMvvPrerequisite({ issues: [{ title: "a", body: "b" }], mvv })).toBe(false);
    expect(hasMvvPrerequisite({ issues: [{ title: "a", body: `{mvv_issue}${MVV_PREREQUISITE}` }], mvv })).toBe(false);
    expect(hasMvvPrerequisite({ issues: [{ title: "a", body: `b${MVV_PREREQUISITE}` }], mvv: null })).toBe(false);
    expect(hasMvvPrerequisite(one("b"))).toBe(true);
  });
});

describe("handoverDigest", () => {
  it("送信先・公開の範囲・文の 1 文字でも違えば違う値になる", () => {
    const base = { repository: "acme/web", private: true, texts: one("本文") };
    const digest = handoverDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(handoverDigest({ ...base, repository: "ACME/Web" })).toBe(digest);
    for (const other of [{ ...base, repository: "acme/api" }, { ...base, private: false }, { ...base, texts: one("本文 ") }, { ...base, texts: one("本文", "請求") }]) expect(handoverDigest(other)).not.toBe(digest);
  });
});

import { DECISIONS_HEADINGS, type DocumentHeading, DRAFT_STATUS, REQUIREMENTS_HEADINGS } from "@nd-factory/contracts/development/documents";
import { DOCUMENT_MAX_BYTES } from "@nd-factory/contracts/document-outline";
import { IMAGE_MAX_BYTES } from "@nd-factory/contracts/operations";
import { CONVERSATION_LANGUAGES, type ConversationLanguage } from "@nd-factory/contracts/values";
import { describe, expect, it } from "vitest";
import { writeDecisions } from "../../src/development/decisions.ts";
import { checkDevelopmentDocuments, type DocumentCheckContext, type DocumentFile } from "../../src/development/document-check.ts";

// 渡す文書の検査（issues/3476/design.md の「渡す文書」）。値はどれも作り物

const UUID = "01890a5d-ac96-774b-bcce-0000000000c1";
const SECRET = "plain-registered-value";
const CONTEXT: DocumentCheckContext = {
  secrets: [SECRET, "first-line-of-value\n  second-line-of-value\n", "key:\n  q7z\nend", "zx9", ""],
  home: "acme/notes",
  homePaths: ["memo/billing/theme.md", "support", "."],
  missionSessions: [12, 3],
  missionTitles: ["秋の企画の相談"],
  projectRepositories: ["acme/web"],
};

const file = (path: string, text: string): DocumentFile => ({ path, bytes: new TextEncoder().encode(text) });
const written = (language: ConversationLanguage, headings: Readonly<Record<string, Readonly<Record<ConversationLanguage, string>>>>, without?: string): string =>
  [DRAFT_STATUS[language], ...Object.entries(headings).flatMap(([id, names]) => (id === without ? [] : [`## ${names[language]}`, "-"]))].join("\n\n");

const REQUIREMENTS = file("requirements.md", written("ja", REQUIREMENTS_HEADINGS));
const DECISIONS = file("decisions.md", written("ja", DECISIONS_HEADINGS));
const PAIR = [REQUIREMENTS, DECISIONS];
const DESIGN_START = `${DRAFT_STATUS.ja}\n\n`;
const check = (files: readonly DocumentFile[], context = CONTEXT) => checkDevelopmentDocuments(files, context);
/** 設計の文書の 3 行目に text を書いた組 */
const withLine = (text: string, context = CONTEXT) => check([...PAIR, file("design.md", DESIGN_START + text)], context);
const AT = { path: "design.md", line: 3 };
const NOTHING_FOUND = { blocked: [], review: [] };

describe("形のそろった文書", () => {
  it("要求・決定・設計・見た目の見本の組に、0 件で返す", () => {
    const design = `---\ntitle: 設計\n---\n# 設計の案\n\n${DESIGN_START}acme/web の一覧の仕様と様式を、docs/mock と CI/CD で確かめる。https://github.com/acme/web/issues/1 と http://localhost:5173 と Amazon S3 を 2026-01-02 に見る。\n`;
    const mock = `<html><svg xmlns="http://www.w3.org/2000/svg"></svg><img src="data:image/png;base64,acme/other+S12/3"></html>`;
    expect(check([...PAIR, file("design.md", design), file("mock/index.html", mock), file("mock/top.webp", "画像")])).toEqual(NOTHING_FOUND);
  });

  it("設計の文書と見た目の見本が無いことだけでは拒まない", () => {
    expect(check(PAIR)).toEqual(NOTHING_FOUND);
  });

  it.each(["requirements.md", "decisions.md"])("%s が無い組は渡せない", (path) => {
    expect(check(PAIR.filter((given) => given.path !== path)).blocked).toEqual([{ kind: "document_missing", path, line: null }]);
  });
});

describe("必ず持つ見出しと先頭の文", () => {
  const FORMS = [
    ["requirements.md", REQUIREMENTS_HEADINGS],
    ["decisions.md", DECISIONS_HEADINGS],
  ] as const;
  const replaced = (path: string, text: string) => check(PAIR.map((given) => (given.path === path ? file(path, text) : given)));

  describe.each(CONVERSATION_LANGUAGES)("言語 %s", (language) => {
    it.each(FORMS)("%s は、見出しがそろえば通り、どれか 1 つが欠ければ渡せない", (path, headings) => {
      expect(replaced(path, written(language, headings))).toEqual(NOTHING_FOUND);
      for (const heading of Object.keys(headings) as DocumentHeading[]) {
        expect(replaced(path, written(language, headings, heading)).blocked).toEqual([{ kind: "heading_missing", path, line: null, heading }]);
      }
    });
  });

  it("コードの囲みの中の見出しは数えない", () => {
    const text = written("ja", DECISIONS_HEADINGS, "ai") + "\n\n```\n## AI の案\n```\n";
    expect(replaced("decisions.md", text).blocked).toEqual([{ kind: "heading_missing", path: "decisions.md", line: null, heading: "ai" }]);
  });

  it.each(["requirements.md", "decisions.md", "design.md"])("%s の先頭に、案であることと承認を受ける場所が無ければ渡せない", (path) => {
    for (const status of ["", "状態: 案", "承認は、このプロジェクトで受ける"]) {
      const files = [...PAIR, file("design.md", DESIGN_START)].map((given) => (given.path === path ? file(path, new TextDecoder().decode(given.bytes).replace(DRAFT_STATUS.ja, status)) : given));
      expect(check(files).blocked).toEqual([{ kind: "status_missing", path, line: null }]);
    }
  });

  it("先頭の文が文書の途中にあれば、渡せない", () => {
    expect(check([...PAIR, file("design.md", `# 設計\n\n前置き\n\n${DRAFT_STATUS.ja}\n`)]).blocked).toEqual([{ kind: "status_missing", path: "design.md", line: null }]);
  });
});

describe("渡せない文字", () => {
  it.each([
    ["secret_shape", `token: ${"ghp_"}${"x".repeat(36)}`],
    ["registered_secret", `値は ${SECRET} とする`],
    ["registered_secret", "    second-line-of-value"],
    ["registered_secret", "短い値の全体 zx9 が入る"],
    ["registered_secret", "語の途中の azx9b にも入る"],
    ["ndf_home", "acme/notes を見る"],
    ["ndf_home", "Notes に書いた"],
    ["ndf_home", "https://github.com/acme/notes.git"],
    ["ndf_home", "See acme/notes."],
    ["ndf_home", "ndf-home-2 から写した"],
    ["ndf_home", "ndf-home.json"],
    ["home_path", "memo/billing/theme.md に書いた"],
    ["home_path", "support/ の下"],
    ["theme_id", `thm_${UUID}`],
    ["mission_session", `ses_${UUID}`],
    ["mission_session", "S12 で決めた"],
    ["mission_session", "S3 で決めた"],
  ])("%s:「%s」", (kind, text) => {
    expect(withLine(text).blocked).toEqual([{ kind, ...AT }]);
  });

  it("HTML の文字の参照で書いた値も見つける", () => {
    const found = check([...PAIR, file("mock/index.html", "<p>a&amp;b&lt;registered</p>")], { ...CONTEXT, secrets: ["a&b<registered"] });
    expect(found.blocked).toEqual([{ kind: "registered_secret", path: "mock/index.html", line: 1 }]);
  });

  it("複数行の値は、どの行も短くても、全体がそろえば渡せない。1 行だけなら本人が決める", () => {
    const whole = withLine("設定:\n    key:\n      q7z\n    end と書く");
    expect(whole.blocked).toEqual([{ kind: "registered_secret", path: "design.md", line: 4 }]);
    expect(withLine("key: と end").blocked).toEqual([]);
  });

  it.each(["S1 と S120", "Amazon S3 と s3://bucket-name", "notes.js と my-notes", "customer-support/ の下"])("別のものを指す「%s」は止めない", (text) => {
    expect(withLine(text).blocked).toEqual([]);
  });

  it("ファイルの名前にある文字も渡せない", () => {
    expect(check([...PAIR, file("mock/S12.html", "")]).blocked).toEqual([{ kind: "mission_session", path: "mock/S12.html", line: null }]);
  });

  it("シークレットの値は、本文にあってもファイルの名前にあっても、結果に含めない", () => {
    const shaped = `${"ghp_"}${"y".repeat(36)}`;
    const text = `${SECRET} ${shaped} https://user:${SECRET}@db.example.com zx9 q7z`;
    const found = check([...PAIR, file("design.md", DESIGN_START + text), file(`mock/${SECRET}.html`, ""), file(`mock/${shaped}.html`, "")]);
    expect(new Set(found.blocked.map(({ kind }) => kind))).toEqual(new Set(["registered_secret", "secret_shape"]));
    for (const value of [SECRET, shaped, "zx9", "q7z"]) expect(JSON.stringify(found)).not.toContain(value);
  });
});

describe("形式と大きさ", () => {
  it.each(["data.csv", "mock/logo.svg", "mock/app.js", "LICENSE"])("%s は扱えない形式で、渡せない", (path) => {
    expect(check([...PAIR, file(path, "a")]).blocked).toEqual([{ kind: "unsupported_format", path, line: null }]);
  });

  it.each([
    ["UTF-8 でない", new Uint8Array([0xff, 0xfe, 0x61, 0x00])],
    ["NUL が混ざる", new Uint8Array([0x61, 0x00, 0x62, 0x00])],
  ])("文字として読めない文書（%s）は渡せない", (_, bytes) => {
    expect(check([...PAIR, { path: "mock/index.html", bytes }]).blocked).toEqual([{ kind: "unsupported_format", path: "mock/index.html", line: null }]);
  });

  it.each([
    ["mock/index.html", DOCUMENT_MAX_BYTES],
    ["notes.markdown", DOCUMENT_MAX_BYTES],
    ["mock/top.png", IMAGE_MAX_BYTES],
  ])("%s は、上限ちょうどなら通り、1 バイト超えれば渡せない", (path, max) => {
    const sized = (size: number) => ({ path, bytes: new Uint8Array(size).fill(0x20) });
    expect(check([...PAIR, sized(max)], { ...CONTEXT, home: "acme/home-notes" })).toEqual(NOTHING_FOUND);
    expect(check([...PAIR, sized(max + 1)]).blocked).toEqual([{ kind: "too_large", path, line: null }]);
  });
});

describe("本人が決めるもの", () => {
  it.each([
    ["email", "ops@example.com へ送る"],
    ["phone", "03-1234-5678"],
    ["phone", "電話は０９０１２３４５６７８"],
    ["phone", "+1 (555) 010-1234"],
    ["phone", "555-010-1234"],
    ["amount", "月に 1,200 円"],
    ["amount", "$30"],
    ["amount", "30 €"],
    ["honorific", "担当は山田さん"],
    ["honorific", "Mr. Smith"],
    ["honorific", "Mme Dupont"],
    ["repository", "acme/other を読む"],
    ["repository", "acme/other#12"],
    ["repository", "git clone github.com/acme/other.git"],
    ["link", "https://example.com/plan"],
    ["link", '<script src="//cdn.example.com/a">'],
    ["short_secret", "値は q7z"],
    ["mission_title", "秋の企画の相談で決めた"],
  ])("%s:「%s」は、場所を返し、渡せないとしない", (kind, text) => {
    expect(withLine(text)).toEqual({ blocked: [], review: [{ kind, ...AT }] });
  });

  it("見つけたすべてのファイルと行を返す", () => {
    const found = check([...PAIR, file("design.md", `${DESIGN_START}a@example.com\r\n無し\r\nb@example.com と ¥100`), file("mock/index.html", "\n<p>c@example.com</p>")]);
    expect(found).toEqual({
      blocked: [],
      review: [
        { kind: "email", path: "design.md", line: 3 },
        { kind: "email", path: "design.md", line: 5 },
        { kind: "amount", path: "design.md", line: 5 },
        { kind: "email", path: "mock/index.html", line: 2 },
      ],
    });
  });
});

describe("決定の文書", () => {
  it("だれが決めたか分からない行は「AI の案」に入り、人が決めたこと・未決の問いと分かれる", () => {
    const text = writeDecisions("ja", [{ text: "一覧から始める", by: "person" }, { text: "色は青", by: "ai" }, { text: "名前は短く", by: null }], ["だれが使うか"]);
    const sections = text.split(/^## /mu).slice(1).map((section) => section.trim().split(/\n+/u));
    expect(sections).toEqual([
      ["人が決めたこと", "- 一覧から始める"],
      ["AI の案", "- 色は青", "- 名前は短く"],
      ["未決の問い", "- だれが使うか"],
    ]);
  });

  it.each(CONVERSATION_LANGUAGES)("中身が無くても、%s で書いた文書は検査を通る", (language) => {
    expect(check([REQUIREMENTS, file("decisions.md", writeDecisions(language, [], []))])).toEqual(NOTHING_FOUND);
  });
});

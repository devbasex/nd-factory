import { describe, expect, it } from "vitest";
import { documentTargetOf, documentUrl, mockPathsOf, mockProblem, mockTargetOf, RELAY_WRITING_RULES, type RelayDraft, relayMissing, relayProblems, sentenceCount } from "../src/relay-rules.ts";
import { clipRelayExcerpt, RELAY_EXCERPT_LINES, RELAY_EXCERPT_MAX, relayMaterial } from "../src/rows/decisions.ts";

// 取り次ぎの資料の書き方の決まりと、読む資料の指す先（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1488）

const SHA = "0a1b2c3d".repeat(5);
const DRAFT: RelayDraft = {
  decide: "AI の会話を続ける 2 つの方式を作って比べる設計で進めるか。",
  points: ["方式は 2 つある。", "どちらも試した。"],
  options: [
    { label: "承認する", description: "実装が始まる", word: "approved" },
    { label: "直してから", description: "設計の PR が直される", word: "request_changes" },
  ],
  recommendation: { option: "承認する", reason: "試行で両方が動いた。比べる材料がそろう。" },
  evidence: ["issue", "file", "commit"].map((kind) => ({ kind, note: "試した結果を書いた所" })),
};

describe("文の数", () => {
  it("日本語の句点・感嘆符・疑問符と、英文の終わりの . で数え、パスや版の中の . では区切らない", () => {
    expect(sentenceCount("決める。")).toBe(1);
    expect(sentenceCount("決める")).toBe(1);
    expect(sentenceCount("A です。B です！C か？")).toBe(3);
    expect(sentenceCount("docs/a.md と 1.2.3 を読む。")).toBe(1);
    expect(sentenceCount("Ship it. Then check.")).toBe(2);
  });
});

describe("取り次ぎの資料の書き方の決まり", () => {
  it("決まりに合う資料は、直す所が無い", () => {
    expect(relayProblems(DRAFT)).toEqual([]);
  });

  it("決めることが 2 文・長すぎる理由・6 つの要点・2 文の要点は、場所と直し方を 1 行ずつ返す", () => {
    const problems = relayProblems({
      ...DRAFT,
      decide: "進めるか。急ぐか。",
      recommendation: { option: "承認する", reason: "一。二。三。" },
      points: ["一。", "二。", "三。", "四。", "五。", "六。七。"],
    });
    expect(problems).toEqual([
      "decide: 1 文にしてください（今は 2 文）",
      "recommendation.reason: 2 文までにしてください（今は 3 文）",
      "points: 1〜5 個にしてください（今は 6 個）",
      "points[5]: 1 文にしてください（今は 2 文）",
    ]);
  });

  it("上限を超える長さは、上限と今の文字数を添えて断る", () => {
    expect(relayProblems({ ...DRAFT, decide: "あ".repeat(121) })).toEqual(["decide: 120 文字までにしてください（今は 121 文字）"]);
    expect(relayProblems({ ...DRAFT, points: ["い".repeat(151)] })).toEqual(["points[0]: 150 文字までにしてください（今は 151 文字）"]);
    expect(relayProblems({ ...DRAFT, recommendation: { option: "承認する", reason: "う".repeat(301) } })).toEqual(["recommendation.reason: 300 文字までにしてください（今は 301 文字）"]);
    expect(relayProblems({ ...DRAFT, options: [{ label: "A", description: "え".repeat(201) }, { label: "B", description: "x" }] })).toEqual(["options[0].description: 200 文字までにしてください（今は 201 文字）"]);
  });

  it("コマンドの出力など、リンクにできない資料は、指せる種類と要点へ書くことを添えて断る", () => {
    expect(relayProblems({ ...DRAFT, evidence: [{ kind: "output", note: "落ちた所" }] })).toEqual(["evidence[0].kind: output はリンクにできません。mock・file・issue・commit のどれかを指すか、分かったことを points に書いてください"]);
  });
});

describe("読む資料の説明", () => {
  it("要点と同じ文は、句点と空白だけが違っても、書き直し方を添えて断る（#1506）", () => {
    expect(relayProblems({ ...DRAFT, evidence: [{ kind: "issue", note: "比べた結果の表" }, { kind: "file", note: " どちらも 試した" }] })).toEqual([
      "evidence[1].note: points[1] と同じ文です。この資料のどこに何が書いてあるかを書いてください",
    ]);
  });
});

describe("読む資料の抜粋の上限", () => {
  it("行と字のどちらの上限を超えても切り、切ったことを残す（#1506）", () => {
    expect(clipRelayExcerpt("a\nb")).toEqual({ excerpt: "a\nb", clipped: false });
    expect(clipRelayExcerpt("a\n".repeat(RELAY_EXCERPT_LINES + 1)).excerpt.split("\n")).toHaveLength(RELAY_EXCERPT_LINES);
    expect(clipRelayExcerpt("長".repeat(RELAY_EXCERPT_MAX + 1))).toEqual({ excerpt: "長".repeat(RELAY_EXCERPT_MAX), clipped: true });
  });
});

describe("読む資料の指す先", () => {
  it("Issue と PR は `owner/name#番号` か `#番号` で、GitHub の Issue の URL にする（GitHub が PR へ転送する）", () => {
    expect(documentTargetOf("issue", "devbasex/ai-plugins#6559")).toEqual({ kind: "issue", repo: "devbasex/ai-plugins", number: 6559, section: null });
    expect(documentTargetOf("issue", "#12")).toEqual({ kind: "issue", repo: null, number: 12, section: null });
    expect(documentTargetOf("issue", "acme/web#12:受け入れ条件")).toEqual({ kind: "issue", repo: "acme/web", number: 12, section: "受け入れ条件" });
    expect(documentUrl({ kind: "issue", repo: null, number: 12, section: null }, "acme/web")).toBe("https://github.com/acme/web/issues/12");
    expect(documentTargetOf("issue", "acme/web#0")).toBeNull();
    expect(documentTargetOf("issue", "https://github.com/acme/web/issues/1")).toBeNull();
  });

  it("サブリポジトリのファイルは `owner/name:パス:行-行` で指し、行の番号だけのコロンはリポジトリと読まない", () => {
    expect(documentTargetOf("file", "devbasex/ai-plugins:docs/ndf/detail/secretary.md")).toEqual({ kind: "file", repo: "devbasex/ai-plugins", path: "docs/ndf/detail/secretary.md", line: null, end: null });
    expect(documentTargetOf("file", "src/a.ts:10-12")).toEqual({ kind: "file", repo: null, path: "src/a.ts", line: 10, end: 12 });
    expect(documentTargetOf("file", "acme/web:src/a.ts:3")).toEqual({ kind: "file", repo: "acme/web", path: "src/a.ts", line: 3, end: null });
    expect(documentTargetOf("file", "../etc/passwd")).toBeNull();
    expect(documentTargetOf("file", "/etc/passwd")).toBeNull();
  });

  it.each([
    ["issue", " #12 ", { kind: "issue", repo: null, number: 12, section: null }],
    ["issue", "#12: ", null],
    ["issue", "#12:  節 ", { kind: "issue", repo: null, number: 12, section: "節" }],
    ["commit", "0a1b2c3", { kind: "commit", repo: null, sha: "0a1b2c3" }],
    ["commit", "main", null],
    ["file", "docs/a.md", { kind: "file", repo: null, path: "docs/a.md", line: null, end: null }],
    ["file", "src/a.ts:10", { kind: "file", repo: null, path: "src/a.ts", line: 10, end: null }],
    ["file", "acme/web:src/a.ts:3-5", { kind: "file", repo: "acme/web", path: "src/a.ts", line: 3, end: 5 }],
    ["file", "acme/web:../a.ts", null],
    ["file", "src//a.ts", null],
    ["file", "", null],
    ["mock", "docs/a.md", null],
    ["", "#12", null],
  ])("種類 %s の %j を読む（現状固定）", (kind, ref, target) => {
    expect(documentTargetOf(kind, ref)).toEqual(target);
  });

  it("ファイルとコミットは、確かめたコミットの SHA の URL にし、区切りの記号も符号にする（載せてよい URL の条件は apps/api の material.test.ts が見る）", () => {
    const file = documentTargetOf("file", "acme/web:docs/設計 (案).md:3-5");
    expect(file).not.toBeNull();
    const url = documentUrl(file!, "acme/web", SHA);
    expect(url).toBe(`https://github.com/acme/web/blob/${SHA}/docs/%E8%A8%AD%E8%A8%88%20%28%E6%A1%88%29.md#L3-L5`);
    const commit = documentTargetOf("commit", "acme/web@0a1b2c3");
    expect(commit).toEqual({ kind: "commit", repo: "acme/web", sha: "0a1b2c3" });
    expect(documentUrl(commit!, "acme/web", SHA)).toBe(`https://github.com/acme/web/commit/${SHA}`);
  });
});

describe("書き直しに抜けている項目（#3880）", () => {
  const HEAD = { premise: "前提", problem: "課題", to_decide: "決めたいこと" };
  type Cited = Parameters<typeof relayMissing>[0]["evidence"][number];
  const cited = (kind: string, ref: string, url: string | null = null): Cited => ({ kind, ref, url });
  const originalOf = (...evidence: Cited[]) => ({ ask: { evidence } }) as unknown as Parameters<typeof relayMissing>[1];
  const missing = (original: Cited, ...kept: Cited[]) => relayMissing({ ...HEAD, evidence: kept }, originalOf(original), "acme/web");

  it.each<[string, Cited, Cited]>([
    ["リポジトリの名前を省いた Issue", cited("issue", "#35"), cited("issue", "acme/web#35:受け入れ条件")],
    ["大文字と小文字だけが違うリポジトリ", cited("issue", "Acme/Web#35"), cited("issue", "acme/web#35")],
    ["節の見出しの付いたファイル", cited("file", "docs/design.md#承認"), cited("file", "acme/web:docs/design.md")],
    ["行の範囲だけが違うファイル", cited("file", "src/env.ts:10-12"), cited("file", "acme/web:src/env.ts:1-20")],
    ["リポジトリを省いた書き直しは、確かめたリンクのリポジトリで比べる", cited("file", "acme/api:src/env.ts"), cited("file", "src/env.ts", "https://github.com/acme/api/blob/0a1b2c3/src/env.ts")],
  ])("同じ資料が残っていると読む: %s", (_name, original, kept) => {
    expect(missing(original, kept)).toEqual([]);
  });

  it.each<[string, Cited, Cited, string]>([
    ["番号の違う Issue", cited("issue", "#35"), cited("issue", "acme/web#36"), "資料「acme/web#35」（evidence の issue）"],
    ["ほかのリポジトリの同じ番号", cited("issue", "#35"), cited("issue", "#35", "https://github.com/acme/api/issues/35"), "資料「acme/web#35」（evidence の issue）"],
    ["パスの違うファイル", cited("file", "src/env.ts:10"), cited("file", "src/a.ts"), "資料「acme/web:src/env.ts:10」（evidence の file）"],
  ])("抜けた資料の名前を返す: %s", (_name, original, kept, name) => {
    expect(missing(original, kept)).toEqual([name]);
  });

  it.each([cited("output", "npm test"), cited("link", "料金の表", "https://example.com/price"), cited("file", "/tmp/result.txt")])("書き直しの資料として指せないものは求めない: %j", (original) => {
    expect(missing(original)).toEqual([]);
  });

  it("元の依頼に承認の対象と資料が無ければ求めない。前提・課題・決めたいことは、空白だけの文も抜けとする", () => {
    expect(relayMissing({ ...HEAD, evidence: [] }, {}, "acme/web")).toEqual([]);
    expect(relayMissing({ ...HEAD, premise: " ", evidence: [] }, null, "acme/web")).toEqual(["前提（premise）"]);
  });
});

describe("捌く者へ頼む文の決まり", () => {
  it("登録していないリポジトリのファイルは evidence に書かず、仕組みが書き足すことを伝える（#3912）", () => {
    expect(RELAY_WRITING_RULES.filter((rule) => rule.includes("登録していないリポジトリ"))).toEqual([expect.stringMatching(/evidence に書かない.+仕組みが.+書き足す/)]);
  });
});

describe("要求の承認のモック（#1698・#2560）", () => {
  const DIFF = ["--- a/docs/mock/panels/index.html", "+++ b/docs/mock/panels/index.html", "@@ -1 +1 @@", "+<p>案</p>", "--- a/docs/mock/old/index.html", "+++ /dev/null", "--- a/docs/design.md", "+++ b/docs/design.md"].join("\n");
  const doc = (kind: string) => ({ kind, note: "見る所" });

  it("差分から、足したか変えたモックの HTML だけを取り、消したものとほかのファイルは取らない", () => {
    expect(mockPathsOf(DIFF)).toEqual(["docs/mock/panels/index.html"]);
    expect(mockPathsOf("+++ b/src/mock/server.ts\n+++ b/docs/hammock/index.html")).toEqual([]);
  });

  it("要求の承認は、先頭のモックか無い理由のある資料が通り、どちらも無い資料は落ちる。ほかの区分は確かめない", () => {
    const bare = { evidence: [doc("issue")] };
    expect(mockProblem("requirement", { evidence: [doc("mock"), doc("issue")] })).toBeNull();
    expect(mockProblem("requirement", { ...bare, no_mock: "見た目を変えない" })).toBeNull();
    expect(mockProblem("requirement", bare)).toContain("no_mock");
    for (const gate of ["design", "merge", "release", "ask", "verify", "other"] as const) expect(mockProblem(gate, bare)).toBeNull();
  });

  it("モックはほかの資料より先に置き、モックがあれば無い理由は書けない", () => {
    expect(relayProblems({ ...DRAFT, evidence: [doc("mock"), doc("mock"), doc("issue")] })).toEqual([]);
    expect(relayProblems({ ...DRAFT, evidence: [doc("issue"), doc("mock")] })).toEqual(["evidence[1]: モックは、ほかの資料より先に置いてください"]);
    expect(relayProblems({ ...DRAFT, evidence: [doc("mock")], no_mock: "無い" })).toEqual(["no_mock: evidence にモックがあるので、外してください"]);
  });

  it("モックの ref は、プロジェクトと共有文書の ID だけを読む", () => {
    const [project_id, id] = ["prj_01890a5d-ac96-774b-bcce-0000000000b1", "doc_01890a5d-ac96-774b-bcce-0000000000d1"];
    expect(mockTargetOf(`${project_id}/${id}`)).toEqual({ project_id, doc: id });
    for (const ref of [id, `${id}/${project_id}`, `https://nd.example.com/p/${project_id}/docs?doc=${id}`]) expect(mockTargetOf(ref)).toBeNull();
  });
});

describe("前の版が作った取り次ぎの資料", () => {
  it("決めること・要点・読む資料のタイトルを持たず、summary だけを持つ資料も読める", () => {
    const old = {
      language: "ja",
      title: "t",
      summary: "s",
      options: [
        { label: "A", description: "a" },
        { label: "B", description: "b" },
      ],
      recommendation: { option: "A", reason: "r" },
      free_text: true,
      evidence: [{ kind: "output", ref: "npm test", command: "npm test", note: null, url: null, excerpt: "", clipped: false, redacted: false }],
    };
    expect(relayMaterial.safeParse(old).success).toBe(true);
  });
});

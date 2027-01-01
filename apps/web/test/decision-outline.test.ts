import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../src/i18n/translate.ts";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { splitExcerpt } from "../src/screens/shared/document-content.tsx";
import { outlineOf, plainText } from "../src/screens/shared/decision-outline.tsx";
import { refHref } from "../src/screens/shared/material-link.tsx";

// 承認と問い合わせの 5 つの並び（決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料）を、取り次ぎの資料か元の資料から組む（#1488）

const t = createTranslator("ja");
const SAMPLES = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item);
const of = (gate: Approval["gate"], relayed = false): Approval => SAMPLES.find((a) => a.gate === gate && (a.relay !== null) === relayed)!;

describe("文の中の Markdown の記号", () => {
  it("コードの印・強調・見出し・リンクの記号を除き、文字だけにする", () => {
    expect(plainText("`src/env.ts` の **環境の一覧** を [読む](https://example.com)")).toBe("src/env.ts の 環境の一覧 を 読む");
    expect(plainText("## 目的\n__大事__")).toBe("目的\n大事");
  });

  it("URL の中の記号は、行き先が変わるので残し、URL を囲む強調の印は除く（#2601）", () => {
    expect(plainText("**https://example.com/a__b__c.zip** を __保存__ する")).toBe("https://example.com/a__b__c.zip を 保存 する");
  });
});

describe("根拠の ref のリンク", () => {
  it("Issue と PR は ref から GitHub の URL にし、リポジトリが無ければ置き場のリポジトリを使う。GitHub にあるか分からないファイル・コミットと、出力はリンクにしない（#3491）", () => {
    expect(refHref("issue", "#34", "acme/api")).toBe("https://github.com/acme/api/issues/34");
    expect(refHref("file", "src/env.ts:10-12", "acme/api")).toBeNull();
    expect(refHref("commit", "0123456", "acme/api")).toBeNull();
    expect(refHref("output", "npm test", "acme/api")).toBeNull();
    expect(refHref("issue", "#34", null)).toBeNull();
  });
});

describe("承認を取り直す依頼の見出し（#3721）", () => {
  it.each(["requirement", "design", "merge", "release"] as const)("%s の依頼でも、題の頭に印を付ける", (gate) => {
    const approval = { ...of(gate), reasked: true };
    expect(outlineOf(approval, t).heading).toBe(`【再承認依頼】${approval.title}`);
    expect(outlineOf(approval, createTranslator("en")).heading).toBe(`[Re-approval request] ${approval.title}`);
    expect(outlineOf({ ...approval, reasked: false }, t).heading).toBe(approval.title);
  });

  it("枠が題を出していれば、見出しに繰り返さない", () => {
    expect(outlineOf({ ...of("design"), reasked: true }, t, true).heading).toBeNull();
  });

  it("題が決めることと同じ文でも印を出し、同じ文は 2 回出さない", () => {
    const approval = of("ask", true);
    const same = { ...approval, title: "進めてよいか", reasked: true, relay: { ...approval.relay!, title: "進めてよいか", decide: "進めてよいか" } };
    expect(outlineOf(same, t)).toMatchObject({ heading: "【再承認依頼】進めてよいか", decide: null });
  });
});

// 現状固定テスト（#3930）: 見出しと決めることの出し分け
describe("見出しと決めることが同じ文のとき", () => {
  const relayed = of("ask", true);
  const sameTitle = (title: string, over: Partial<Approval> = {}): Approval => ({ ...relayed, ...over, title, relay: { ...relayed.relay!, title, decide: title } });

  it.each([
    ["枠が題を出していない", false, false, { heading: null, decide: "**進めてよいか**" }],
    ["枠が題を出している", true, false, { heading: null, decide: null }],
    ["枠が題を出していて、取り直す", true, true, { heading: null, decide: null }],
  ])("%s", (_name, titled, reasked, expected) => {
    expect(outlineOf(sameTitle("**進めてよいか**", { reasked }), t, titled)).toMatchObject(expected);
  });

  it("取り次ぎの題が依頼の題と違えば、枠が題を出していても見出しに出す", () => {
    const approval = { ...relayed, title: "依頼の題", relay: { ...relayed.relay!, title: "取り次ぎの題", decide: "決めること" } };
    expect(outlineOf(approval, t, true)).toMatchObject({ heading: "取り次ぎの題", decide: "決めること" });
    expect(outlineOf({ ...approval, reasked: true }, t)).toMatchObject({ heading: "【再承認依頼】取り次ぎの題", decide: "決めること" });
  });
});

describe("5 つの並び", () => {
  it("前提・課題・決めたいこと・承認の対象を足した取り次ぎの資料でも、推す回答・要点・選択肢・読む資料は消えずに出て、決めることは資料の決めたいことになる（#3880）", () => {
    const approval = of("ask", true);
    const head = { premise: "検証環境の話", problem: "場所が足りない", to_decide: "足すか", target: { title: "検証環境の設計" } };
    const { decide, recommendation, points, options, documents } = outlineOf({ ...approval, relay: { ...approval.relay!, ...head } }, t);
    expect({ decide, recommendation, points, options }).toEqual({ decide: head.to_decide, recommendation: approval.relay!.recommendation, points: approval.relay!.points, options: approval.relay!.options });
    expect(documents.map((d) => d.title)).toEqual(["Issue #34", "環境の一覧"]);
  });

  it("取り次ぎの資料からは、決めること・推す回答・要点・選択肢・タイトルつきの読む資料を組み、見出しは決めることと違うときだけ出す", () => {
    const outline = outlineOf(of("ask", true), t);
    expect(outline.decide).toBe("e2e を流す検証環境を、今月だけ足すか。");
    expect(outline.heading).toBe("e2e を流す検証環境を、今月だけ足してよいか");
    expect(outline.recommendation?.option).toBe("今月だけ足す");
    expect(outline.points).toHaveLength(3);
    expect(outline.options.map((o) => o.label)).toEqual(["今月だけ足す", "来週まで待つ"]);
    expect(outline.documents.map((d) => [d.title, d.href])).toEqual([
      ["Issue #34", "https://github.com/acme/api/issues/34"],
      ["環境の一覧", expect.stringMatching(/^https:\/\/github\.com\/acme\/api\/blob\/[0-9a-f]{40}\/src\/env\.ts#L10-L12$/) as string],
    ]);
  });

  it("中身を持つのにリンクの無い読む資料（Redmine のチケット）は、GitHub の同じ番号の Issue へリンクしない。中身を持たない前の版の資料は ref からリンクにする（#2358）", () => {
    const approval = of("ask", true);
    const issue = { kind: "issue" as const, ref: "acme/api#34", title: "チケット", command: null, note: "条件", url: null, excerpt: "", clipped: false, redacted: false };
    const { documents } = outlineOf({ ...approval, relay: { ...approval.relay!, evidence: [{ ...issue, content: { kind: "unavailable" } }, issue] } }, t);
    expect(documents.map((d) => d.href)).toEqual([null, "https://github.com/acme/api/issues/34"]);
    // 管理先が Redmine と分かっていても、中身を持つ資料は補わない。持たない資料の `#R番号` は Redmine を開く（#2359）
    const tracker = { kind: "redmine" as const, url: "https://redmine.example.com" };
    const ticket = { ...issue, ref: "#R34" };
    const known = outlineOf({ ...approval, tracker, relay: { ...approval.relay!, evidence: [{ ...issue, content: { kind: "unavailable" } }, ticket] } }, t);
    expect(known.documents.map((d) => d.href)).toEqual([null, "https://redmine.example.com/issues/34"]);
  });

  it("前の版の取り次ぎの資料（決めることと要点が無い）は、決めることにタイトルを、要点に要約を出し、タイトルを 2 回出さない", () => {
    const approval = of("ask", true);
    const { decide: _d, points: _p, ...relay } = approval.relay!;
    const outline = outlineOf({ ...approval, relay: { ...relay, summary: "共有の環境は来週まで埋まっている" } }, t);
    expect(outline.decide).toBe(relay.title);
    expect(outline.heading).toBe(approval.title);
    expect(outline.points).toEqual(["共有の環境は来週まで埋まっている"]);
  });

  it("取り次ぎの資料が無い質問は、元の質問から組み、URL の無いファイルの根拠は、リンクにせずに抜粋を持たせる（#3491）", () => {
    const ask = of("ask");
    const outline = outlineOf(ask, t);
    expect(outline.decide).toBe(ask.material!.ask!.question);
    expect(outline.heading).toBeNull();
    expect(outline.documents.map((d) => d.href)).toEqual([null, "https://github.com/acme/api/issues/34"]);
    expect(outline.documents[0]?.content?.excerpt).toBe(ask.material!.ask!.evidence[0]!.excerpt);
  });

  it("枠の見出しが依頼のタイトルを出す所では、同じ文の見出しと決めることを繰り返さない", () => {
    const ask = of("ask");
    expect(ask.title).toBe(ask.material!.ask!.question);
    expect(outlineOf(ask, t, true)).toMatchObject({ heading: null, decide: null });
    expect(outlineOf(of("design"), t, true)).toMatchObject({ heading: null, decide: "この設計で実装を始めてよいか" });
    expect(outlineOf(of("design"), t).heading).toBe("ログイン画面の設計の承認");
  });

  it("検証依頼は推す回答を持たず、3 つの回答と対象の Issue へのリンクを出す", () => {
    const outline = outlineOf(of("verify"), t);
    expect(outline.recommendation).toBeNull();
    expect(outline.options.map((o) => o.label)).toEqual(["期待どおり", "期待と違う", "できない・後で"]);
    expect(outline.documents[0]?.href).toBe("https://github.com/acme/api/issues/123");
  });

  it("要求の承認は、受け入れ条件で作ってよいかを問い、選ぶと作り始めるか条件を直すかを示す（#1960）", () => {
    const outline = outlineOf(of("requirement"), t);
    expect(outline.decide).toBe("この受け入れ条件で作ってよいか");
    expect(outline.options).toEqual([
      { label: "承認", description: "この受け入れ条件で作り始めます" },
      { label: "却下", description: "理由を入力して却下します。受け入れ条件が直されたら、もう一度承認を求められます" },
    ]);
  });

  it("設計の承認とリリースの確認は、区分ごとの決めることと、回答のボタンと同じ名前の選択肢を出す", () => {
    const design = outlineOf(of("design"), t);
    expect(design.decide).toBe("この設計で実装を始めてよいか");
    expect(design.options).toEqual([
      { label: "承認", description: "実装が始まります" },
      { label: "変更要求", description: "直す所を入力します。設計が直されたら、もう一度承認を求められます" },
    ]);
    const release = outlineOf(of("release"), t);
    expect(release.decide).toBe("この設計と中身で、このバージョンをリリースしてよいか");
    // 設計の項目を知らせない前の版の NDF では、設計を見たことにしない
    const old = of("release");
    expect(outlineOf({ ...old, material: { ...old.material!, designs: undefined } }, t).decide).toBe("このバージョンをリリースしてよいか");
    expect(release.options.map((o) => o.label)).toEqual(["承認", "却下"]);
    expect(release.points).toContain("新しい機能が 1 件あります");
  });
});

it("設計の承認の要点は、目的・変えないこと・決めることを、数で切らずに先頭へ出す（#2697）", () => {
  const design = of("design");
  const decisions = Array.from({ length: 6 }, (_, i) => ({ decide: `問い ${i}`, recommendation: "案", reason: "訳" }));
  const { points } = outlineOf({ ...design, material: { ...design.material!, purpose: "早く探す", unchanged: ["並び順"], decisions } }, t);
  expect(points.slice(0, 8)).toEqual(["何のために: 早く探す", "変更しないこと: 並び順", ...decisions.map((d) => `あわせて決めること: ${d.decide} → 推す案: 案（理由: 訳）`)]);
});

describe("設計の承認のモック（#1698）", () => {
  const PROJECT = "prj_01890a5d-ac96-774b-bcce-0000000000b1";
  const DOC = "doc_01890a5d-ac96-774b-bcce-0000000000d1";
  const relayOf = (over: object): Approval => ({ ...of("design"), relay: { ...of("ask", true).relay!, ...over } });

  it("取り次ぎの資料のモックは、共有文書を開くリンクとして先頭に出す", () => {
    const mock = { kind: "mock" as const, ref: `${PROJECT}/${DOC}`, title: "パネルのモック", command: null, note: "分ける所", url: null, excerpt: "", clipped: false, redacted: false };
    const { documents } = outlineOf(relayOf({ evidence: [mock, ...of("ask", true).relay!.evidence] }), t);
    expect(documents[0]).toMatchObject({ title: "パネルのモック", href: null, to: `/p/${PROJECT}/docs?doc=${DOC}` });
    expect(documents).toHaveLength(3);
  });

  it("要求の承認のモックは、資料の並びで後ろにあっても、読む資料の先頭に出す（#2559）", () => {
    const mock = { kind: "mock" as const, ref: `${PROJECT}/${DOC}`, title: "絞り込みのモック", command: null, note: null, url: null, excerpt: "", clipped: false, redacted: false };
    const approval = { ...relayOf({ evidence: [...of("ask", true).relay!.evidence, mock] }), gate: "requirement" as const };
    expect(outlineOf(approval, t).documents.map((d) => d.title)).toEqual(["絞り込みのモック", "Issue #34", "環境の一覧"]);
  });

  it("モックの無い設計は、無いことと理由を先頭に出す", () => {
    expect(outlineOf(relayOf({ no_mock: "見た目を変えない設計" }), t).documents[0]).toEqual({ title: "モックはありません", note: "見た目を変えない設計", href: null, to: null });
  });

  it("取り次ぎの資料が無ければ、差分が変えたモックを、その Pull Request の版の文書ビューアで開くリンクを先頭に出す", () => {
    const design = of("design");
    const approval: Approval = { ...design, pull_request: { ...design.pull_request, url: "https://github.com/acme/web/pull/36" } as Approval["pull_request"], material: { ...design.material!, designs: undefined, diff: "+++ b/docs/mock/panels/index.html\n+++ b/docs/design.md" } };
    const { documents } = outlineOf(approval, t);
    expect(documents[0]).toMatchObject({ title: "モック docs/mock/panels/index.html", href: null });
    const to = new URL(documents[0]!.to!, "https://nd.example.com");
    expect([to.pathname, Object.fromEntries(to.searchParams)]).toEqual([`/p/${approval.project_id}/docs`, { repo: "acme/web", ref: "pr:36", path: "docs/mock/panels/index.html" }]);
    expect(documents[1]?.href).toBe("https://github.com/acme/web/pull/36");
  });
});

describe("読む資料の抜粋", () => {
  it("初めの 6 行を先に出し、残りを続きにする。改行の無い長い文は字の数で分け、文字を落とさない（#1506）", () => {
    expect(splitExcerpt("1\n2")).toEqual({ head: "1\n2", rest: "" });
    expect(splitExcerpt("1\n2\n3\n4\n5\n6\n7\n8")).toEqual({ head: "1\n2\n3\n4\n5\n6", rest: "7\n8" });
    const { head, rest } = splitExcerpt("😀".repeat(400));
    expect(head).toBe("😀".repeat(300));
    expect(head + rest).toBe("😀".repeat(400));
  });
});

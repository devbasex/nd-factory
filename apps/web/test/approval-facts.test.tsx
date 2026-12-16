import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalFacts } from "../src/screens/shared/approval-material.tsx";
import { render, unmountAll } from "./support/render.tsx";

// NOTE: 現状固定（#801 のリファクタリングの前に、承認カードの変更の量・CI・未確認のこと・含む PR の件数の短い表示を固定する）。根拠は仕様でなく今の出力

type Row = Record<string, unknown>;
type Facts = Parameters<typeof ApprovalFacts>[0]["approval"];
const [DESIGN] = (approvalsGetDoc as unknown as { normal: { item: Row }[] }).normal.map((r) => r.item) as [Row];

afterEach(unmountAll);

const github = { head_sha: "0".repeat(40), changed_files: 3, changed_lines: 40, ci: "success" };
const approvalOf = (gate: string, material: Row | null, pr: Row | null): Facts => ({ ...DESIGN, gate, material, pull_request: pr }) as unknown as Facts;

function factsOf(approval: Facts): string[][] {
  const { host } = render(<ApprovalFacts approval={approval} />);
  return [...host.querySelectorAll("dl > div")].map((div) => [div.querySelector("dt")?.textContent ?? "", div.querySelector("dd")?.textContent ?? ""]);
}

describe("承認カードの短い表示（現状固定）", () => {
  it("NDF が知らせた値を出す", () => {
    const material = {
      change_size: { state: "known", files: 2, additions: 10, deletions: 4 },
      ci: { state: "known", result: "failed" },
      unverified: { state: "known", items: [{ what: "a", impact: "b" }] },
    };
    expect(factsOf(approvalOf("merge", material, { url: "https://github.com/acme/web/pull/1", github }))).toEqual([["変更量", "ファイル 2 個、+10 −4 行"], ["CI", "CI は失敗しました。"], ["未確認のこと", "1 件"]]);
  });

  it("NDF が知らせなければ GitHub から読んだ値を出し、それも無ければ知らせない版と出す", () => {
    expect(factsOf(approvalOf("design", {}, { url: "https://github.com/acme/web/pull/1", github }))).toEqual([["変更量", "変更したファイル 3 個、40 行。"], ["CI", "CI は成功しました。"], ["未確認のこと", "このバージョンの NDF は対応していません"]]);
    expect(factsOf(approvalOf("design", null, null))).toEqual([["変更量", "このバージョンの NDF は対応していません"], ["CI", "このバージョンの NDF は対応していません"], ["未確認のこと", "このバージョンの NDF は対応していません"]]);
  });

  it("無いか取れなかった値は、どう無いかを短く出す", () => {
    const material = {
      change_size: { state: "none", detail: "差分なし" },
      ci: { state: "unavailable", reason: "読めない" },
      unverified: { state: "none", detail: "無い" },
    };
    expect(factsOf(approvalOf("design", material, { url: "https://github.com/acme/web/pull/1", github }))).toEqual([["変更量", "なし"], ["CI", "取得できませんでした"], ["未確認のこと", "なし"]]);
  });

  it("リリースの確認は、変更の量と CI の代わりに含む PR の件数を出す", () => {
    expect(factsOf(approvalOf("release", { included_pulls: { state: "known", items: [{ number: 1, title: "a" }, { number: 2, title: "b" }] }, unverified: { state: "unavailable", reason: "x" } }, null))).toEqual([["含まれる Pull Request", "2 件"], ["未確認のこと", "取得できませんでした"]]);
    expect(factsOf(approvalOf("release", { included_pulls: { state: "none", detail: "無い" } }, null))).toEqual([["含まれる Pull Request", "なし"], ["未確認のこと", "このバージョンの NDF は対応していません"]]);
  });
});

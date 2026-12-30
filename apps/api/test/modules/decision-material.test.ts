import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { describe, expect, it } from "vitest";
import { cleanMaterial } from "../../src/modules/decisions/material.ts";

// 承認資料の掃除（docs/nd-factory/detail/decisions.md の「承認資料」）が、項目ごとにどの上限で切り、どの順で並べるか。
// NOTE: 現状固定。根拠はリファクタリング（#3683）の前の出力で、項目の並びは表へ置く JSON の並びと同じ

const BARE: ApprovalMaterial = { summary: null, design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };

/** どの上限よりも長い文。頭に項目の名前を持つ */
const long = (name: string): string => `${name} ${"x ".repeat(12_000)}`;

/** 長い文を「項目の名前:残った長さ」に替えた写し */
const lengths = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (_key, v: unknown) => (typeof v === "string" && / x/.test(v) ? `${v.split(" ")[0]}:${v.length}` : v));

/** 項目 1 つを 1 行にし、並びの順も比べられるようにする */
const fields = (material: ApprovalMaterial): string => Object.entries(lengths(material) as object).map(([name, value]) => `${name} ${JSON.stringify(value)}`).join("\n");

const finding = { severity: long("severity"), aspect: long("aspect"), path: long("path"), line: 3, body: long("body") };

const FULL: ApprovalMaterial = {
  summary: long("summary"),
  design_review: { skipped: long("skipped"), rounds: 2, findings: [finding] },
  diff: long("diff"),
  merge: { pulls: [long("pull")], head: long("head"), into: long("into"), deploys_checked: [long("deploy")], risks: [long("risk")], reask: long("reask") },
  version: long("version"),
  on_github: long("on_github"),
  recommendation: long("recommendation"),
  confirmations: long("confirmations"),
  unreleased: long("unreleased"),
  purpose: long("purpose"),
  acceptance_criteria: [long("acceptance")],
  unchanged: [long("unchanged")],
  decisions: [{ decide: long("decide"), recommendation: long("recommend"), reason: long("reason") }],
  approved_criteria: [long("approved")],
  behavior_change: { state: "known", before: long("before"), after: long("after") },
  impact: { state: "known", changed: [long("changed")], api: { result: "changed", detail: long("api") }, data: { result: "unchanged", detail: long("data") }, config: { result: "unchecked", detail: long("config") } },
  criteria: { state: "known", items: [{ criterion: long("criterion"), met: true, test: long("test") }] },
  ci: { state: "known", result: "failed", head: long("head"), passed: 7, failed: [long("failed")], running: [long("running")] },
  review: { state: "known", rounds: 2, fixes: 1, findings: [{ ...finding, round: 2, handed_to_fix: true }] },
  unverified: { state: "known", items: [{ what: long("what"), impact: long("impact") }] },
  rollback: { state: "known", steps: long("steps"), minutes: 5, data_change: false },
  change_size: { state: "known", files: 1, additions: 2, deletions: 3 },
  user_impact: { state: "known", features: [long("feature")], fixes: [long("fix")], compatibility: long("compatibility") },
  included_pulls: { state: "known", items: [{ number: 12, title: long("title") }] },
  level_reason: { state: "known", text: long("text") },
  designs: [{ state: "none", issue: 1, pr: 2, title: null, detail: long("detail") }],
  unknown_fields: [long("unknown")],
  truncated: ["evidence"],
  omitted: [{ name: "evidence", count: 1 }],
};

describe("cleanMaterial", () => {
  it("必ずある項目だけの資料は、省いた項目を足さずにそのまま返す", () => {
    expect(JSON.stringify(cleanMaterial(BARE))).toBe(JSON.stringify(BARE));
  });

  it("どの項目も、決めた上限で切り、決めた順に並べる。要約を切ったら truncated に足す", () => {
    expect(fields(cleanMaterial(FULL))).toMatchInlineSnapshot(`
      "summary "summary:19999"
      design_review {"skipped":"skipped:2000","rounds":2,"findings":[{"severity":"severity:32","aspect":"aspect:64","path":"path:500","line":3,"body":"body:4000"}]}
      diff "diff:24005"
      merge {"pulls":["pull:2000"],"head":"head:64","into":"into:2000","deploys_checked":["deploy:2000"],"risks":["risk:2000"],"reask":"reask:2000"}
      version "version:64"
      on_github "on_github:2000"
      recommendation "recommendation:2000"
      confirmations "confirmations:2000"
      unreleased "unreleased:2000"
      purpose "purpose:2000"
      acceptance_criteria ["acceptance:2000"]
      unchanged ["unchanged:2000"]
      decisions [{"decide":"decide:2000","recommendation":"recommend:2000","reason":"reason:2000"}]
      approved_criteria ["approved:2000"]
      behavior_change {"state":"known","before":"before:2000","after":"after:2000"}
      impact {"state":"known","changed":["changed:2000"],"api":{"result":"changed","detail":"api:2000"},"data":{"result":"unchanged","detail":"data:2000"},"config":{"result":"unchecked","detail":"config:2000"}}
      criteria {"state":"known","items":[{"criterion":"criterion:2000","met":true,"test":"test:2000"}]}
      ci {"state":"known","result":"failed","head":"head:64","passed":7,"failed":["failed:2000"],"running":["running:2000"]}
      review {"state":"known","rounds":2,"fixes":1,"findings":[{"severity":"severity:32","aspect":"aspect:64","path":"path:500","line":3,"body":"body:4000","round":2,"handed_to_fix":true}]}
      unverified {"state":"known","items":[{"what":"what:2000","impact":"impact:2000"}]}
      rollback {"state":"known","steps":"steps:4000","minutes":5,"data_change":false}
      change_size {"state":"known","files":1,"additions":2,"deletions":3}
      user_impact {"state":"known","features":["feature:2000"],"fixes":["fix:2000"],"compatibility":"compatibility:2000"}
      included_pulls {"state":"known","items":[{"number":12,"title":"title:2000"}]}
      level_reason {"state":"known","text":"text:2000"}
      designs [{"state":"none","issue":1,"pr":2,"title":null,"detail":"detail:2000"}]
      unknown_fields ["unknown:100"]
      truncated ["evidence","summary"]
      omitted [{"name":"evidence","count":1}]"
    `);
  });

  it("無し・取れなかった項目は、その文だけを切る。取れなかった未確認の項目は、NDF が見つけたものも切って残す", () => {
    const told: ApprovalMaterial = {
      ...BARE,
      behavior_change: { state: "none", detail: long("detail") },
      impact: { state: "unavailable", reason: long("reason") },
      unverified: { state: "unavailable", reason: long("reason"), items: [{ what: long("what"), impact: long("impact") }] },
    };
    expect(fields(cleanMaterial(told))).toMatchInlineSnapshot(`
      "summary null
      design_review null
      diff null
      merge null
      behavior_change {"state":"none","detail":"detail:2000"}
      impact {"state":"unavailable","reason":"reason:2000"}
      unverified {"state":"unavailable","reason":"reason:2000","items":[{"what":"what:2000","impact":"impact:2000"}]}
      unknown_fields []
      truncated []"
    `);
  });

  it("null の欄は null のまま返す", () => {
    const merge = { pulls: [], head: null, into: null, deploys_checked: [], risks: [], reask: null };
    const material: ApprovalMaterial = { ...BARE, design_review: { skipped: null, rounds: null, findings: [] }, merge };
    expect(cleanMaterial(material)).toEqual(material);
  });
});

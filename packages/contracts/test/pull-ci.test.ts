import { describe, expect, it } from "vitest";
import { ciWaitingOn, pullCiOf } from "../src/pull-ci.ts";

// PR の CI の状態に、nd-factory が付ける承認のチェックを数えない（docs/nd-factory/detail/decisions.md の「人が今答えられるものだけを出す」、#3671）

const counts = (all: Record<string, number>) => Object.entries(all).map(([state, count]) => ({ state, count }));
type Checks = { state: string; own?: string; runs?: Record<string, number>; statuses?: Record<string, number>; total?: number };
/** 先頭のコミットの応答。statuses は、承認のチェック（own）を含まない件数 */
const commit = ({ state, own, runs = {}, statuses = {}, total }: Checks) => {
  const all = [...counts(runs), ...counts(statuses), ...(own === undefined ? [] : [{ state: own, count: 1 }])];
  const contexts = { totalCount: total ?? all.reduce((sum, { count }) => sum + count, 0), checkRunCountsByState: counts(runs), statusContextCountsByState: all.slice(Object.keys(runs).length) };
  return { status: own === undefined ? null : { context: { state: own } }, statusCheckRollup: { state, contexts } };
};

describe("pullCiOf", () => {
  it.each<[string, Checks, string]>([
    ["ほかのチェックが済み、承認のチェックだけが待ち", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 18, SKIPPED: 2, NEUTRAL: 1 }, statuses: { SUCCESS: 1 } }, "success"],
    ["承認が済み、どれも成功", { state: "SUCCESS", own: "SUCCESS", runs: { SUCCESS: 18 } }, "success"],
    ["承認のチェックが無く、どれも成功", { state: "SUCCESS", runs: { SUCCESS: 18 } }, "success"],
    ["ほかのチェックも動いている", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 18, IN_PROGRESS: 1 } }, "pending"],
    ["ほかのステータスも待っている", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 18 }, statuses: { PENDING: 1 } }, "pending"],
    ["承認は済んだが、ほかのチェックが動いている", { state: "PENDING", own: "SUCCESS", runs: { SUCCESS: 18, QUEUED: 1 } }, "pending"],
    ["ほかのチェックが落ちた", { state: "FAILURE", own: "PENDING", runs: { SUCCESS: 18, FAILURE: 1 } }, "failure"],
    ["GitHub がまとめて待ちとしていても、落ちたチェックを済んだと数えない", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 18, FAILURE: 1 } }, "pending"],
    ["100 件を超え、どれも済んだ", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 150 } }, "success"],
    ["100 件を超え、1 件が動いている", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 150, IN_PROGRESS: 1 } }, "pending"],
    ["状態ごとの件数が全部の件数に足りない（読めなかった分がある）", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 100 }, total: 151 }, "pending"],
    ["待ちの承認のチェックのほかに無い", { state: "PENDING", own: "PENDING" }, "none"],
    ["済んだ承認のチェックのほかに無い", { state: "SUCCESS", own: "SUCCESS" }, "none"],
  ])("%s", (_name, checks, expected) => {
    expect(pullCiOf(commit(checks))).toBe(expected);
  });

  it("チェックの無い PR は none、形の違う応答は、済んだと読まずに null", () => {
    expect(pullCiOf({ status: null, statusCheckRollup: null })).toBe("none");
    expect(pullCiOf({ status: null, statusCheckRollup: { state: "SUCCESS" } })).toBeNull();
    expect(pullCiOf(undefined)).toBeNull();
  });
});

describe("ciWaitingOn", () => {
  it.each<[string, Checks, string | null]>([
    ["承認のチェックだけが待ち", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 18, SKIPPED: 2 }, statuses: { SUCCESS: 1 } }, "own"],
    ["承認のチェックのほかに無い", { state: "PENDING", own: "PENDING" }, "own"],
    ["ほかのチェックも動いている", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 18, IN_PROGRESS: 1 } }, "others"],
    ["承認は済み、ほかのチェックが動いている", { state: "PENDING", own: "SUCCESS", runs: { QUEUED: 1 } }, "others"],
    ["承認のチェックが無く、ほかのチェックが動いている", { state: "EXPECTED", runs: { QUEUED: 1 } }, "others"],
    ["読めなかったチェックがある", { state: "PENDING", own: "PENDING", runs: { SUCCESS: 100 }, total: 151 }, "others"],
    ["どれも成功", { state: "SUCCESS", own: "SUCCESS", runs: { SUCCESS: 18 } }, null],
    ["ほかのチェックが落ちた", { state: "FAILURE", own: "PENDING", runs: { FAILURE: 1 } }, null],
  ])("%s", (_name, checks, expected) => {
    expect(ciWaitingOn(commit(checks))).toBe(expected);
  });

  it("チェックの無い PR と、形の違う応答は null", () => {
    expect(ciWaitingOn({ status: null, statusCheckRollup: null })).toBeNull();
    expect(ciWaitingOn(undefined)).toBeNull();
  });
});

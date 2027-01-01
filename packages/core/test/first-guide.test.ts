import { describe, expect, it } from "vitest";
import { type FirstGuideInput, firstGuideProgress } from "../src/first-guide.ts";

// 最初の 1 件の案内の段の判定（#4013。docs/nd-factory/first-guide.md の「段の決め方」）

const AT = "2027-01-01T00:00:00.000Z";
const DECIDED = { ndf: true, phase: "initial", approval_elsewhere: false } as const;
const progress = (input: Partial<FirstGuideInput> = {}) => firstGuideProgress({ facts: DECIDED, readsDefaultBranch: true, taskFinishedAt: null, resultSeenAt: null, ...input });

describe("設定を入れる段", () => {
  it.each([
    ["既定のブランチに .ndf/ がある", { ndf: true, approval_elsewhere: false }, "done"],
    ["既定のブランチに .ndf/ が無い", { ndf: false, approval_elsewhere: false }, "todo"],
    ["始めたときに .ndf/ があったが、既定のブランチを読めていない", { ndf: true }, "unknown"],
    ["始めたときに .ndf/ が無く、既定のブランチを読めていない", { ndf: false }, "unknown"],
    ["リポジトリの値が届いていない", null, "unknown"],
  ] as const)("%s", (_name, facts, state) => {
    expect(progress({ facts }).states.setup).toBe(state);
  });

  it.each([
    ["見つけた", true, "done"],
    ["見つけなかった", false, "todo"],
  ] as const)("既定のブランチを読まない前の nd ランタイムが、始めたときに .ndf/ を%s", (_name, ndf, state) => {
    expect(progress({ facts: { ndf }, readsDefaultBranch: false }).states.setup).toBe(state);
  });
});

describe("承認の範囲を決める段", () => {
  it.each([
    ["既定のブランチに phase がある", { ndf: true, phase: "early", approval_elsewhere: false }, "done"],
    ["phase は無いが、承認の要り方を別に設定してある", { ndf: true, approval_elsewhere: true }, "done"],
    ["phase は読めたが、別の設定は読めない", { ndf: true, phase: "production" }, "done"],
    ["マージ前の Pull Request があるだけで、既定のブランチにはどちらも無い", { ndf: true, approval_elsewhere: false }, "todo"],
    ["前の nd ランタイムが、値を送らない", { ndf: true }, "unknown"],
    ["リポジトリの値が届いていない", null, "unknown"],
  ] as const)("%s", (_name, facts, state) => {
    expect(progress({ facts }).states.approval).toBe(state);
  });

  it("NDF が勧める値だけが届いても、済みにしない", () => {
    const facts = { ndf: true, approval_elsewhere: false, phase_recommended: "initial" } as const;
    expect(progress({ facts }).states.approval).toBe("todo");
  });
});

describe("小さい 1 件を任せる段と、結果を見る段", () => {
  it("任せた 1 件の終わった時刻が無ければ、済んでいない", () => {
    expect(progress()).toMatchObject({ states: { task: "todo", result: "todo" }, next: "task" });
  });

  it("1 件が終わっても、結果を見たことが残るまでは、結果を見る段が次になる", () => {
    expect(progress({ taskFinishedAt: AT })).toMatchObject({ states: { task: "done", result: "todo" }, next: "result" });
  });

  it("残した時刻を読み直しても、実行の記録によらず、済んだ段と次の段が変わらない", () => {
    const before: FirstGuideInput = { facts: DECIDED, readsDefaultBranch: true, taskFinishedAt: AT, resultSeenAt: null };
    const reopened = JSON.parse(JSON.stringify(before)) as FirstGuideInput;
    expect(firstGuideProgress(reopened)).toEqual(firstGuideProgress(before));
    expect(firstGuideProgress(reopened)).toEqual({ states: { setup: "done", approval: "done", task: "done", result: "todo" }, next: "result" });
  });
});

describe("次の段", () => {
  it("済んでいない最初の段になる", () => {
    expect(progress({ facts: { ndf: false, approval_elsewhere: false } }).next).toBe("setup");
    expect(progress({ facts: { ndf: true, approval_elsewhere: false }, taskFinishedAt: AT }).next).toBe("approval");
  });

  it("承認の範囲が分からなければ、飛ばして 1 件を任せる段を選ぶ", () => {
    expect(progress({ facts: { ndf: true }, readsDefaultBranch: false }).next).toBe("task");
  });

  it("設定を入れる段が分からなければ、1 件を任せる段を勧めない。終わった 1 件の結果は見られる", () => {
    expect(progress({ facts: { ndf: true } }).next).toBeNull();
    expect(progress({ facts: null }).next).toBeNull();
    expect(progress({ facts: null, taskFinishedAt: AT }).next).toBe("result");
  });

  it("「あとで決める」で飛ばした承認の範囲は、ほかの段が残る間は選ばず、最後に残れば選ぶ。済みにはしない", () => {
    const facts = { ndf: true, approval_elsewhere: false } as const;
    expect(progress({ facts, approvalLater: true })).toMatchObject({ states: { approval: "todo" }, next: "task" });
    expect(progress({ facts, approvalLater: true, taskFinishedAt: AT }).next).toBe("result");
    expect(progress({ facts, approvalLater: true, taskFinishedAt: AT, resultSeenAt: AT }).next).toBe("approval");
  });

  it("4 つの段がすべて済むと、無しになる", () => {
    expect(progress({ taskFinishedAt: AT, resultSeenAt: AT })).toEqual({ states: { setup: "done", approval: "done", task: "done", result: "done" }, next: null });
  });
});

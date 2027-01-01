import { describe, expect, it } from "vitest";
import { isDirectChange } from "../src/direct-setting-changes.ts";
import { settingPlanRequest } from "../src/operations/machine/setting-proposals.ts";
import { settingRefusalOf } from "../src/setting-refusals.ts";

// 確認なしで変えられる設定の一覧と、変える・戻す要求の形（issues/3877/design.md）

const id = (kind: string) => `${kind}_01890a5d-ac96-774b-bcce-000000000011`;
const [session_id, project_id, change_id] = [id("ses"), id("prj"), id("scg")];
const request_id = "01890a5d-ac96-774b-bcce-000000000012";
const RENAME = { kind: "project_rename", project_id, name: "acme-shop" } as const;
const allows = (doc_paths: string[], now: string[], doc_branch: string | null = null) => isDirectChange({ kind: "repository_documents", project_id, github_repo: "acme/docs", doc_branch, doc_paths }, { doc_branch: null, doc_paths: now });

describe("確認なしで変えられる設定の一覧", () => {
  it("文書の場所は、ブランチが同じで、新しい置き場がどれも今の置き場の中にあるときだけ当たる", () => {
    for (const [next, now] of [[["docs"], ["docs"]], [["b", "a"], ["a", "b"]], [["docs/a/b"], ["docs"]], [["any"], ["."]]] as const) expect(allows([...next], [...now]), String(next)).toBe(true);
    for (const [next, now] of [[["docs", "x"], ["docs"]], [["docs2"], ["docs"]], [["docs"], ["docs/a"]], [["."], ["docs"]]] as const) expect(allows([...next], [...now]), String(next)).toBe(false);
    expect(allows(["docs"], ["docs"], "main")).toBe(false);
  });
});

describe("設定の要求の形", () => {
  const accepts = (more: object) => settingPlanRequest.safeParse({ session_id, changes: [], ...more }).success;

  it("mode ごとに要る項目がそろったものだけを受ける。mode の無い要求は、名前の変更を今のとおり受けない", () => {
    for (const given of [{}, { mode: "read" }, { mode: "plan", changes: [RENAME] }, { mode: "change", request_id, changes: [RENAME] }, { mode: "revert", request_id, change_id }]) expect(accepts(given), JSON.stringify(given)).toBe(true);
    const faults = [{ changes: [RENAME] }, { change_id }, { mode: "read", changes: [RENAME] }, { mode: "plan" }, { mode: "change", changes: [RENAME] }, { mode: "change", request_id }, { mode: "change", request_id, change_id, changes: [RENAME] }, { mode: "revert", request_id }, { mode: "revert", change_id }, { mode: "revert", request_id, change_id, changes: [RENAME] }];
    for (const given of faults) expect(accepts(given), JSON.stringify(given)).toBe(false);
  });
});

describe("戻せないときと、ミッションのセッションの案内", () => {
  it("戻しの食い違いだけは、今の値を伝えて上書きしてよいかを聞くよう返す", () => {
    expect(settingRefusalOf("state_mismatch", "revert").next).toMatch(/今の値.*上書き.*聞いて/);
    expect(settingRefusalOf("state_mismatch", "change")).toEqual(settingRefusalOf("state_mismatch"));
    expect(settingRefusalOf("role_insufficient", "revert")).toEqual(settingRefusalOf("role_insufficient"));
  });

  it("ミッションのセッションには、API を直に呼ぶ今の道を返す", () => {
    expect(settingRefusalOf("change_not_in_mission").next).toMatch(/API を直に呼んで/);
  });
});

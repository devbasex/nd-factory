import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { OperationDef } from "../src/operation.ts";
import { operationByName } from "../src/operations/index.ts";

// スプリントの一覧と詳細（R3・R5）の操作の形（#28 の受け入れ条件 9・11）

const UUID = "01935b4e-7c2a-7d10-8f3e-00000000d001";
const SPRINT = `spr_${UUID}`;
const PROJECT = `prj_${UUID}`;

const op = (name: string): OperationDef => operationByName(name)!;
const itemOf = (name: string) => op(name).item as z.ZodType;
const accepts = (name: string, value: unknown) => itemOf(name).safeParse(value).success;
type Row = Record<string, unknown>;
const firstItems = (name: string) => (op(name).examples!.normal![0] as { items: Row[]; next_cursor: string | null });

describe("sprints.cancel のアイテム", () => {
  const base = { sprint_id: SPRINT, version: 1, idempotency_key: UUID };

  it("理由は任意で、照合の値と冪等キーの無いアイテムは受けない", () => {
    expect(accepts("sprints.cancel", base)).toBe(true);
    expect(accepts("sprints.cancel", { ...base, reason: "作り物の理由" })).toBe(true);
    expect(accepts("sprints.cancel", { ...base, reason: "" })).toBe(false);
    const { version: _v, ...noVersion } = base;
    expect(accepts("sprints.cancel", noVersion)).toBe(false);
    const { idempotency_key: _k, ...noKey } = base;
    expect(accepts("sprints.cancel", noKey)).toBe(false);
  });

  it("取り消した後の sprints.get の見本は、取り消した状態で版が上がる", () => {
    const after = op("sprints.get").examples!.after!["sprints.cancel"] as { item: Row }[];
    expect(after.some((r) => r.item["sprint_id"] === SPRINT && r.item["state"] === "canceled" && r.item["version"] === 2)).toBe(true);
  });
});

describe("スプリントの詳細の読み出しのアイテム", () => {
  it("レーン・進捗の事象・費用の記録は 1 つのプロジェクトの 1 つのスプリントで読み、ページを送れる", () => {
    for (const name of ["lanes.list", "progress_events.list", "usage_records.list"]) {
      expect(accepts(name, { project_ids: [PROJECT], sprint_id: SPRINT })).toBe(true);
      expect(accepts(name, { project_ids: [PROJECT], sprint_id: SPRINT, limit: 50, cursor: "c" })).toBe(true);
      expect(accepts(name, { project_ids: [PROJECT], sprint_id: "spr_x" })).toBe(false);
      // 読むプロジェクトを省いたアイテムは受けない
      expect(accepts(name, { sprint_id: SPRINT })).toBe(false);
    }
  });

  it("レーンと進捗の事象は、プロジェクトを 1 つだけ指し、スプリントを省けない", () => {
    for (const name of ["lanes.list", "progress_events.list"]) {
      expect(accepts(name, { project_ids: [PROJECT] })).toBe(false);
      expect(accepts(name, { project_ids: [PROJECT, PROJECT], sprint_id: SPRINT })).toBe(false);
    }
  });

  it("費用の記録は、範囲の無いアイテムを受けない", () => {
    expect(accepts("usage_records.list", {})).toBe(false);
    expect(accepts("usage_records.list", { project_ids: [] })).toBe(false);
    expect(accepts("usage_records.list", { project_ids: [PROJECT] })).toBe(true);
  });

  it("承認の依頼と問いの一覧は、1 つのスプリントで絞れる", () => {
    for (const name of ["approvals.list", "questions.list"]) expect(accepts(name, { state: "waiting", sprint_id: SPRINT })).toBe(true);
  });
});

describe("見本", () => {
  it("進捗の事象の normal は新しい順の 50 件で、続きのページがある", () => {
    const page = firstItems("progress_events.list");
    expect(page.items).toHaveLength(50);
    expect(page.next_cursor).not.toBeNull();
    const times = page.items.map((r) => Date.parse(r["occurred_at"] as string));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("レーンの normal は、after で待つレーンと PR を持つレーンを含む", () => {
    const lanes = firstItems("lanes.list").items;
    expect(lanes.some((l) => (l["after"] as unknown[]).length > 0)).toBe(true);
    expect(lanes.some((l) => (l["issues"] as Row[]).some((i) => i["pull_request"] !== null))).toBe(true);
  });

  it("sprints.get の normal は、一覧の見本の先頭と同じスプリントを動いている状態で返す", () => {
    const [first] = op("sprints.get").examples!.normal as { item: Row }[];
    expect(first!.item).toMatchObject({ sprint_id: SPRINT, state: "running" });
    expect(first!.item["started_by_name"]).toEqual(expect.any(String));
  });
});

// スプリントを始める（R4）の操作の形（#28 の受け入れ条件 10）
describe("sprints.create のアイテム", () => {
  const issues = (n: number) => Array.from({ length: n }, (_, i) => `acme/web#${i + 1}`);
  const MACHINE = `mch_${UUID}`;
  const base = { project_id: PROJECT, machine_id: MACHINE, idempotency_key: UUID };

  it("課題は 1〜20 件で、0 件と 21 件は受けない", () => {
    expect(accepts("sprints.create", { ...base, issues: issues(1) })).toBe(true);
    expect(accepts("sprints.create", { ...base, issues: issues(20) })).toBe(true);
    expect(accepts("sprints.create", { ...base, issues: [] })).toBe(false);
    expect(accepts("sprints.create", { ...base, issues: issues(21) })).toBe(false);
  });

  it("入力欄の形も 0 件を足りない、21 件を多すぎるとして外す", () => {
    const fields = op("sprints.create").fields!;
    const codeOf = (n: number) => fields.safeParse({ machine_id: MACHINE, issues: issues(n) }).error?.issues[0]?.code;
    expect(codeOf(0)).toBe("too_small");
    expect(codeOf(21)).toBe("too_big");
  });

  it("レーンの順は任意で、プロジェクトと冪等キーの無いアイテムは受けない", () => {
    const lanes = [{ repository: "acme/ui", after: ["acme/web"] }];
    expect(accepts("sprints.create", { ...base, issues: ["acme/web#1", "acme/ui#2"], lanes })).toBe(true);
    expect(accepts("sprints.create", { machine_id: MACHINE, issues: issues(1), idempotency_key: UUID })).toBe(false);
    expect(accepts("sprints.create", { machine_id: MACHINE, issues: issues(1), project_id: PROJECT })).toBe(false);
    expect(accepts("sprints.create", { issues: issues(1), project_id: PROJECT, idempotency_key: UUID })).toBe(false);
  });

  it("使える量の上限と、割り当ての移し・資格情報の差し替えの 409 を理由に持つ", () => {
    const codes = op("sprints.create").reasons.map((r) => r.code);
    expect(codes).toEqual(expect.arrayContaining(["monthly_cap_reached", "credential_rotation_in_progress", "project_transfer_in_progress"]));
  });

  it("始められない理由を、要るものごとに分けて持つ", () => {
    const codes = op("sprints.create").reasons.map((r) => r.code);
    expect(codes).toEqual(expect.arrayContaining(["not_machine_owner", "repo_not_allowed", "ndf_unusable", "issue_in_progress", "repo_not_in_project"]));
  });

  it("課題を指せない理由を、プロジェクトに無いリポジトリ・App が読めない・開いていないに分ける（#255）", () => {
    expect(op("issue_candidates.list").reasons.map((r) => r.code)).toEqual(["repo_not_in_project", "issues_unreadable", "issue_not_open"]);
  });

  it("始めた後の sprints.list と sprints.get の見本は、成功の結果と同じ ID のスプリントを持つ", () => {
    const created = (op("sprints.create").examples!.normal as { item: Row }[]).map((r) => r.item["sprint_id"]);
    const listed = (op("sprints.list").examples!.after!["sprints.create"] as Row[]).map((r) => r["sprint_id"]);
    const got = (op("sprints.get").examples!.after!["sprints.create"] as { item: Row }[]).map((r) => r.item["sprint_id"]);
    expect(listed).toEqual(created);
    expect(got).toEqual(created);
  });
});

describe("スプリントを始める画面の読み出し", () => {
  it("課題の候補はプロジェクトで読み、絞り込みは 100 字まで", () => {
    expect(accepts("issue_candidates.list", { project_id: PROJECT })).toBe(true);
    expect(accepts("issue_candidates.list", { project_id: PROJECT, query: "q".repeat(100) })).toBe(true);
    expect(accepts("issue_candidates.list", { project_id: PROJECT, query: "q".repeat(101) })).toBe(false);
    expect(accepts("issue_candidates.list", {})).toBe(false);
  });

  it("候補の normal は、1 回に選べる上限より多い 21 件以上を持つ", () => {
    expect(firstItems("issue_candidates.list").items.length).toBeGreaterThan(20);
  });

  it("使える量と実行の場所はチームの ID だけで指し、プロジェクトの ID では指せない", () => {
    for (const name of ["usage.get", "execution_settings.get"]) {
      expect(accepts(name, { team_id: `team_${UUID}` })).toBe(true);
      expect(accepts(name, { project_id: PROJECT })).toBe(false);
      expect(accepts(name, { team_id: `team_${UUID}`, project_id: PROJECT })).toBe(false);
      expect(accepts(name, {})).toBe(false);
    }
  });

  it("使える量の見本は、始められる月と、判定の理由で始められない月を持つ", () => {
    const items = [...(op("usage.get").examples!.normal as { item: Row }[]), ...(op("usage.get").examples!.edge as { item: Row }[])];
    expect(items.some((r) => r.item["start_blocked"] === null)).toBe(true);
    expect(items.some((r) => r.item["start_blocked"] === "monthly_cap_reached")).toBe(true);
  });
});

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
    expect(lanes.some((l) => l["pull_request"] !== null)).toBe(true);
  });

  it("sprints.get の normal は、一覧の見本の先頭と同じスプリントを動いている状態で返す", () => {
    const [first] = op("sprints.get").examples!.normal as { item: Row }[];
    expect(first!.item).toMatchObject({ sprint_id: SPRINT, state: "running" });
    expect(first!.item["started_by_name"]).toEqual(expect.any(String));
  });
});

import { describe, expect, it } from "vitest";
import { human, issue, OWNER, PRJ, refusal, type Result, world } from "./world.ts";

// issue_candidates.list

describe("Issue の候補（#568・#255）", () => {
  const many = Array.from({ length: 190 }, (_, k) => issue(k + 1, { milestone: k % 50 === 0 ? "v1" : null }));
  const all = async (w: ReturnType<typeof world>, item: object) => {
    const rows: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const page: Result = await w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ, ...item, ...(cursor === null ? {} : { cursor }) });
      expect(page).toMatchObject({ ok: true });
      rows.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor !== null);
    return rows;
  };

  it("190 件あるリポジトリもカーソルで最後まで読め、リポジトリとマイルストーンで絞れる", async () => {
    const w = world({ issues: { "acme/Web": many, "acme/api": [issue(1)], "acme/docs": "unreadable" } });
    expect(await all(w, {})).toHaveLength(191);
    expect(await all(w, { repository: "acme/web" })).toHaveLength(190);
    const marked = await all(w, { milestone: "v1" });
    expect(marked.map((r) => r["issue"])).toEqual(["acme/Web#1", "acme/Web#51", "acme/Web#101", "acme/Web#151"]);
    expect((await all(w, { query: "#190" })).map((r) => r["number"])).toEqual([190]);
  });

  it("担当者の名前か、担当者のいないことで絞れる。絞らなければ全部を返す（#2235）", async () => {
    const w = world({ issues: { "acme/Web": [issue(1), issue(2), issue(3)] }, assignees: { 1: "acme-dev", 2: "acme-ops" } });
    const numbers = async (item: object) => (await all(w, { repository: "acme/web", ...item })).map((r) => r["number"]);
    expect(await numbers({ assignee: "acme-dev" })).toEqual([1]);
    expect(await numbers({ assignee: "(none)" })).toEqual([3]);
    expect(await numbers({})).toEqual([1, 2, 3]);
  });

  it("番号で指した Issue を返し、指せないときは理由を分ける", async () => {
    const w = world({ issues: { "acme/Web": many, "acme/docs": "unreadable" } });
    const one = (ref: string) => w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ, issue: ref });
    expect((await one("acme/web#188")).items).toMatchObject([{ issue: "acme/Web#188", author: "acme-dev" }]);
    expect(await one("acme/elsewhere#1")).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(await one("acme/docs#1")).toMatchObject(refusal(409, "issues_unreadable"));
    expect(await one("acme/web#999")).toMatchObject(refusal(409, "issue_not_open"));
  });

  it("どのリポジトリの Issue も読めなければ issues_unreadable", async () => {
    const w = world({ issues: { "acme/Web": "unreadable", "acme/api": "unreadable", "acme/docs": "unreadable" } });
    expect(await w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ })).toMatchObject(refusal(409, "issues_unreadable"));
  });
});

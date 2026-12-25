import { describe, expect, it } from "vitest";
import { MCH, mission, OWNER, SES, uuid, world } from "./world.ts";

// ミッションの証明の主体（docs/nd-factory/mission-freedom.md の「ミッションの証明」）。振り分けと本物のハンドラーを、偽の表の上で動かす

const DIGEST = "a".repeat(64);
const refused = (path: string) => ({ kind: "problem", status: 403, reason: "human_only", url: `https://app.example.com${path}` });
type World = ReturnType<typeof world>;
const lastActor = (w: World) => w.table.rows("audit").at(-1)?.["actor"];

describe("ミッションの証明", () => {
  it.each([
    ["リリース", "release", "release"],
    ["設計", "approve_design", "design"],
    ["取り返しのつかない操作", "approve_rollout", "other"],
  ])("%s の承認に答えると 403 で、その承認を開く URL が付き、承認は待ちのまま残る", async (_what, step, gate) => {
    const w = world();
    w.session();
    const material = { summary: "", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };
    expect(await w.requestApproval({ container_id: SES, repository: "acme/web", issue: 12, pr: 80, step, what: "確かめ", digest: DIGEST, material })).toBe("recorded");
    // 本人と同じ一覧を読める
    const waiting = async () => (await w.read(mission(OWNER), "approvals.list", { state: "waiting" })).items;
    const [row] = await waiting();
    expect(row).toMatchObject({ gate });
    const id = String(row?.["approval_id"]);
    expect(await w.call(mission(OWNER), "approvals.answer", { approval_id: id, version: row?.["version"], material_digest: DIGEST, answer: "approved" })).toEqual(refused(`/approvals?item=approval:${id}`));
    expect(await waiting()).toEqual([row]);
  });

  it.each([
    ["sessions.create", {}, "/signin"],
    ["login_links.create", { idp: "github" }, "/me?item=logins"],
    ["logins.create", { link_id: uuid(1) }, "/me?item=logins"],
  ])("ログインを作る・つなぐ %s は 403 で、本人が押すページの URL が付く", async (operation, item, path) => {
    expect(await world().call(mission(OWNER), operation, item)).toEqual(refused(path));
  });

  it("セッションの削除は、要素の 403 に URL が付く", async () => {
    const w = world();
    w.session();
    expect(await w.read(mission(OWNER), "session_containers.delete", { machine_id: MCH, session_id: SES })).toEqual({ ok: false, status: 403, reason: "human_only", url: "https://app.example.com/sessions" });
  });

  it("操作の記録に、断った操作も読んだ操作も、利用者とミッションのセッションが残る", async () => {
    const w = world();
    const actor = { kind: "mission", user_id: OWNER, session_id: SES };
    await w.call(mission(OWNER), "sessions.create", {});
    expect(lastActor(w)).toEqual(actor);
    await w.read(mission(OWNER), "teams.list", {});
    expect(lastActor(w)).toEqual(actor);
  });
});

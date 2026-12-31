import { developmentConfirmationRow } from "@nd-factory/contracts/development/confirmation";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { type GithubApp, GithubContentsError } from "../../src/modules/projects/github-app.ts";
import { issued, setupSessions, signedIn } from "./mission-world.ts";
import { delegation, human, id, MEMBER, mission, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, T0, TEAM } from "./world.ts";

// 渡してよい印（issues/3476/design.md の「渡してよい印」）。本人のログイン・つないだタブ・ミッションの証明は HTTP の入口から呼ぶ

const CREATE = "development_confirmations.create";
const LIST = "development_confirmations.list";
const DIGEST = "a".repeat(64);
const REPO = 2001;
const ME = human(OWNER);
const DAY = 86_400_000;
const SEEN = { visibility: "private", team_id: TEAM };
const ITEM = { digest: DIGEST, repository_id: REPO, project_id: PRJ, seen: SEEN };
const DESTINATION = { repository_id: REPO, visibility: "private", project_id: PRJ, team_id: TEAM };
const NOWHERE = { digest: DIGEST, repository_id: null, project_id: null };

async function setup() {
  // GitHub の側の今の値。cause は、GitHub が断る理由
  const hub = { visibility: "PRIVATE", repositories: [{ repository_id: REPO, name: "acme/Web", private: true }], cause: null as "rate" | "access" | null };
  const github = {
    installation: async () => ({ account: "acme", state: "active", repositories: hub.repositories }),
    contents: async () => {
      if (hub.cause !== null) throw new GithubContentsError(hub.cause);
      return { query: async () => ({ visibility: hub.visibility }) };
    },
  } as unknown as GithubApp;
  const w = await setupSessions({ github });
  const rows = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("DEVELOPMENT_CONFIRMATION#"));
  const list = async (who: Principal = ME, digest = DIGEST) => (await w.read(who, LIST, { digest })).items;
  return { ...w, hub, rows, list };
}

describe("印を付ける", () => {
  it("本人のログインだけが付けられ、つないだタブ・ミッションの証明・委任は 403 human_only で、行が残らない", async () => {
    const w = await setup();
    for (const call of [signedIn(w, ME, "bcn_unknown"), await issued(w)]) expect(await call(CREATE, ITEM)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await w.call(delegation(OWNER), CREATE, ITEM)).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.rows()).toEqual([]);
    expect(await signedIn(w, ME)(CREATE, ITEM)).toMatchObject({ status: 200, item: { confirmation_id: expect.stringMatching(/^dcf_/) } });
    expect(w.rows()).toHaveLength(1);
  });

  it("見られないプロジェクトと、無いプロジェクトは 404 になる", async () => {
    const w = await setup();
    for (const project_id of [OTHER_PRJ, id("prj", 0x999)]) expect(await signedIn(w, ME)(CREATE, { ...ITEM, project_id })).toMatchObject({ status: 404, reason: "not_found" });
    expect(w.rows()).toEqual([]);
  });

  it("行は要約値と ID だけを持ち、付けた時刻から 30 日後に消える", async () => {
    const w = await setup();
    await w.call(ME, CREATE, ITEM);
    const [row] = w.rows();
    expect(developmentConfirmationRow.strict().parse(Object.fromEntries(Object.entries(row!).filter(([name]) => name !== "pk" && name !== "sk")))).toMatchObject({ user_id: OWNER, digest: DIGEST, destination: DESTINATION });
    expect(row!["expire_at"]).toBe(Math.floor((Date.parse(String(row!["created_at"])) + 30 * DAY) / 1000));
    expect(Date.parse(String(row!["created_at"]))).toBeGreaterThanOrEqual(T0);
  });

  it("文書の中身を添えた要求は受けない", async () => {
    const w = await setup();
    expect(await w.call(ME, CREATE, { ...ITEM, text: "要求の本文" })).toMatchObject({ status: 400, reason: "item_invalid" });
    expect(w.rows()).toEqual([]);
  });

  it.each([
    ["チーム", { visibility: "private", team_id: OTHER_TEAM }],
    ["公開の範囲", { visibility: "public", team_id: TEAM }],
  ])("本人が見た%sが今の値と違えば、付けない", async (_name, seen) => {
    const w = await setup();
    expect(await w.call(ME, CREATE, { ...ITEM, seen })).toEqual(refusal(409, "state_mismatch"));
    expect(w.rows()).toEqual([]);
  });

  it("プロジェクトに無いリポジトリと、公開の範囲を読めないリポジトリには付けない", async () => {
    const w = await setup();
    expect(await w.call(ME, CREATE, { ...ITEM, repository_id: 9999 })).toEqual(refusal(409, "repo_not_in_project"));
    w.hub.cause = "access";
    expect(await w.call(ME, CREATE, ITEM)).toEqual(refusal(409, "documents_unreadable"));
    w.hub.cause = "rate";
    expect(await w.call(ME, CREATE, ITEM)).toEqual(refusal(503, "github_rate_limited"));
    expect(w.rows()).toEqual([]);
  });
});

describe("印を読む", () => {
  it("本人のログインとミッションの証明には、その要約値の印と valid が返り、ほかの要約値・ほかの利用者・委任には返らない", async () => {
    const w = await setup();
    const { item } = await signedIn(w, ME)(CREATE, ITEM);
    for (const call of [signedIn(w, ME), await issued(w)]) {
      expect(await call(LIST, { digest: DIGEST })).toMatchObject({ status: 200, items: [{ confirmation_id: item!["confirmation_id"], digest: DIGEST, destination: DESTINATION, valid: true }] });
      // 中身を変えた後の要約値
      expect(await call(LIST, { digest: "b".repeat(64) })).toMatchObject({ status: 200, items: [] });
    }
    expect(await signedIn(w, human(MEMBER))(LIST, { digest: DIGEST })).toMatchObject({ status: 200, items: [] });
    expect(await w.list(mission(MEMBER))).toEqual([]);
    expect(await w.read(delegation(OWNER), LIST, { digest: DIGEST })).toEqual(refusal(404, "not_found"));
  });

  it.each<[string, (w: Awaited<ReturnType<typeof setup>>) => void]>([
    ["公開の範囲", (w) => void (w.hub.visibility = "PUBLIC")],
    ["チーム", (w) => (w.seat(OTHER_TEAM, OWNER, "member"), w.project(PRJ, OTHER_TEAM))],
    ["リポジトリ", (w) => void (w.hub.repositories = [{ repository_id: 7, name: "acme/Web", private: true }])],
  ])("渡す先の%sが変わると、valid が偽になる", async (_name, change) => {
    const w = await setup();
    await w.call(ME, CREATE, ITEM);
    expect(await w.list()).toMatchObject([{ valid: true }]);
    change(w);
    expect(await w.list()).toMatchObject([{ valid: false }]);
  });

  it("公開の範囲を読めないときは、変わったとは答えず、理由を返す", async () => {
    const w = await setup();
    await w.call(ME, CREATE, ITEM);
    w.hub.cause = "rate";
    expect(await w.read(ME, LIST, { digest: DIGEST })).toEqual(refusal(503, "github_rate_limited"));
  });

  it("リポジトリとプロジェクトを null にした印は、渡す先が空だと分かる形で返る", async () => {
    const w = await setup();
    expect(await w.call(ME, CREATE, NOWHERE)).toMatchObject({ ok: true });
    expect(await w.list()).toMatchObject([{ destination: null, valid: true }]);
    // 片方だけを null にした要求は受けない
    expect(await w.call(ME, CREATE, { ...ITEM, project_id: null })).toMatchObject({ status: 400, reason: "item_invalid" });
  });

  it("30 日を過ぎた印は、行がまだ消えていなくても返らない", async () => {
    const w = await setup();
    await w.call(ME, CREATE, NOWHERE);
    w.now.ms += 30 * DAY;
    expect(w.rows()).toHaveLength(1);
    expect(await w.list()).toEqual([]);
  });
});

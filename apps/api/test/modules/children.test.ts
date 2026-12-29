import { CLOSED_TO_CHILD, OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { childCodec, invitationCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, loginCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { Principal } from "@nd-factory/core/auth";
import { authorize, visibleProjectIds } from "@nd-factory/core/authorize";
import { type Id, newId } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { createChildOf, createSeatsOf, readTeamSeats, seatOf } from "../../src/modules/teams/seats-of.ts";
import { delegation, human, INC, MEMBER, mission, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, TEAM, world } from "./world.ts";

// 子どもの利用者の見える範囲（docs/nd-factory/kids-mode.md の「子どもの利用者の見える範囲」）。
// 行を置いて、本物の読み手と認可の判定で照らす

const AT = "2026-12-01T00:00:00.000Z";
const base = { schema_version: 1 as const, version: 1, incarnation: INC };

function setup() {
  const w = world();
  const CHILD = newId("usr", w.clock);
  const SIBLING = newId("usr", w.clock);
  const OWN = newId("prj", w.clock);
  const SIBLINGS = newId("prj", w.clock);
  const MISSING = newId("prj", w.clock);
  const child = (user_id: Id<"usr">, team_id: Id<"team"> = TEAM) => w.table.seed("teams", writeRow(childCodec, { ...base, team_id, user_id, nickname: "そら", birth_year: 2015, birth_month: 6, stage: "g5", stage_fixed: false, added_at: AT }));
  for (const user_id of [CHILD, SIBLING]) {
    w.table.seed("users", writeRow(userCodec, { ...base, user_id, login_count: 1, display_name: "acme-dev", created_at: AT }));
    w.table.seed("users", writeRow(cognitoSubjectCodec, { ...base, cognito_sub: `sub-${user_id}`, cognito_username: `google_${user_id}`, idp: "google", subject: user_id, user_id, bound_auth_time: AT }));
  }
  child(CHILD);
  child(SIBLING);
  w.project(OWN, TEAM, { child_user_id: CHILD, name: "own" });
  w.project(SIBLINGS, TEAM, { child_user_id: SIBLING, name: "sibling" });
  const listed = async (who: Principal) => ((await w.read(who, "projects.list", {})) as unknown as { items: { project_id: string }[] }).items.map((p) => p.project_id).sort();
  const get = (who: Principal, project_id: string) => w.read(who, "projects.get", { project_id });
  return { ...w, child, listed, get, CHILD, SIBLING, OWN, SIBLINGS, MISSING };
}

describe("子どもの利用者に見えるプロジェクト", () => {
  it("自分の作品だけが一覧に載って読め、同じチームのほかの子どもの作品・大人のプロジェクト・ほかのチームのプロジェクトは、無いプロジェクトと同じ 404 になる", async () => {
    const w = setup();
    expect(await w.listed(human(w.CHILD))).toEqual([w.OWN]);
    expect(await w.get(human(w.CHILD), w.OWN)).toMatchObject({ ok: true, item: { project_id: w.OWN, name: "own" } });
    const missing = await w.get(human(w.CHILD), w.MISSING);
    expect(missing).toMatchObject(refusal(404, "not_found"));
    for (const hidden of [w.SIBLINGS, PRJ, OTHER_PRJ]) expect(await w.get(human(w.CHILD), hidden)).toEqual(missing);
    expect(await w.listed(human(w.SIBLING))).toEqual([w.SIBLINGS]);
  });

  it("子どもの委任とミッションの証明にも、自分の作品のほかは見えない", async () => {
    const w = setup();
    for (const who of [{ ...delegation(w.CHILD), scope: { projectIds: [w.OWN, w.SIBLINGS, PRJ], operations: "manage" } } as Principal, mission(w.CHILD)]) {
      expect(await visibleProjectIds(who, w.deps.scope)).toEqual([w.OWN]);
      expect(await w.get(who, w.SIBLINGS)).toMatchObject(refusal(404, "not_found"));
    }
  });

  it("認可がプロジェクトかチームで照らす操作は、どれも、自分の作品のほかを無いものと同じ 404 にする", async () => {
    const w = setup();
    const hidden = [{ project_id: w.SIBLINGS }, { project_id: PRJ }, { project_id: OTHER_PRJ }, { team_id: TEAM }, { team_id: OTHER_TEAM }];
    let checked = 0;
    for (const op of OPERATIONS) {
      const targets = await Promise.all(hidden.map((item) => w.deps.scope.projectOfTarget(op, item)));
      const decision = await authorize(human(w.CHILD), op, hidden, w.deps.scope);
      if (!("items" in decision)) continue;
      decision.items.forEach((item, k) => {
        // 対象を持たない操作は、ハンドラーが席を直に読んで照らす（下の「認可を通さず席を直に読む所」）
        if (targets[k]?.kind !== "project" && targets[k]?.kind !== "team") return;
        checked += 1;
        expect(item, `${op.name} ${JSON.stringify(hidden[k])}`).toEqual({ decision: "deny", status: 404, reason: "not_found" });
      });
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("作品がほかのチームへ移るか、割り当てが外れると、作った子どもにも見えない", async () => {
    const w = setup();
    w.project(w.OWN, OTHER_TEAM, { child_user_id: w.CHILD });
    expect(await w.listed(human(w.CHILD))).toEqual([]);
    expect(await w.get(human(w.CHILD), w.OWN)).toMatchObject(refusal(404, "not_found"));
    w.project(w.OWN, TEAM, { child_user_id: w.CHILD, current_team_id: undefined });
    expect(await w.get(human(w.CHILD), w.OWN)).toMatchObject(refusal(404, "not_found"));
  });
});

describe("子どもの利用者の属するチーム", () => {
  it("外した子どもには、自分の作品も見えず、チームも作れない", async () => {
    const w = setup();
    const row = w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: `CHILD#${w.CHILD}` })!;
    w.table.seed("teams", { ...row, removed_at: AT });
    expect(await w.get(human(w.CHILD), w.OWN)).toMatchObject(refusal(404, "not_found"));
    expect(await w.call(human(w.CHILD), "teams.create", { name: "acme-kids" })).toMatchObject(refusal(403, "role_insufficient"));
  });

  it("チームを作れず、ほかのチームへの招待も受けられず、席は増えない", async () => {
    const w = setup();
    const before = w.table.rows("teams");
    const invitation_id = newId("inv", w.clock);
    const email = "kid@example.com";
    const invite = writeRow(invitationCodec, { ...base, invitation_id, team_id: OTHER_TEAM, email, role: "owner", created_by: OUTSIDER, created_at: AT, expires_at: "2099-01-01T00:00:00.000Z" });
    w.table.seed("teams", invite);
    w.table.seed("users", writeRow(loginCodec, { ...base, user_id: w.CHILD, idp: "google", subject: "kid", cognito_sub: "sub-kid", bound_auth_time: AT, account_label: email, email_verified: true, linked_at: AT }));
    for (const who of [human(w.CHILD), mission(w.CHILD)]) {
      expect(await w.call(who, "teams.create", { name: "acme-kids" })).toMatchObject(refusal(403, "role_insufficient"));
      expect(await w.call(who, "invitations.accept", { team_id: OTHER_TEAM, invitation_id })).toMatchObject(refusal(403, "role_insufficient"));
    }
    expect(w.table.rows("teams")).toHaveLength(before.length + 1);
    expect(CLOSED_TO_CHILD).toEqual(["teams.create", "invitations.accept"]);
  });

  it("チームそのものは見えず、見守る人も子どもを持ち主にできない", async () => {
    const w = setup();
    expect(await w.read(human(w.CHILD), "teams.list", {})).toMatchObject({ ok: true, items: [] });
    expect(await w.read(human(w.CHILD), "teams.get", { team_id: TEAM })).toMatchObject(refusal(404, "not_found"));
    expect(await w.call(human(OWNER), "seats.update", { team_id: TEAM, user_id: w.CHILD, role: "owner", version: 1 })).toMatchObject({ ok: false });
    expect(await seatOf(w.db, TEAM, w.CHILD)).toBeNull();
  });

  it("自分の作品でも、持ち主だけの操作は 403 になる", async () => {
    const w = setup();
    expect(await w.read(human(w.CHILD), "projects.update", { project_id: w.OWN, name: "renamed", version: 1 })).toMatchObject(refusal(403, "role_insufficient"));
  });

  it("子どもの行が 2 つのチームにあるか、行の形が合わないときは、何も見えず、チームも作れない", async () => {
    const twoTeams = setup();
    twoTeams.child(twoTeams.CHILD, OTHER_TEAM);
    const broken = setup();
    broken.table.seed("teams", { pk: `TEAM#${TEAM}`, sk: `CHILD#${broken.CHILD}`, team_id: TEAM, user_id: broken.CHILD });
    for (const w of [twoTeams, broken]) {
      expect(await w.listed(human(w.CHILD))).toEqual([]);
      expect(await w.get(human(w.CHILD), w.OWN)).toMatchObject(refusal(404, "not_found"));
      expect(await w.call(human(w.CHILD), "teams.create", { name: "acme-kids" })).toMatchObject(refusal(403, "role_insufficient"));
    }
  });
});

describe("認可を通さず席を直に読む所", () => {
  it("子どもは席の読み手のどれにも出ず、持ち主とメンバーの席は変わらない", async () => {
    const w = setup();
    expect(await seatOf(w.db, TEAM, w.CHILD)).toBeNull();
    expect(await createSeatsOf(w.db)(w.CHILD)).toEqual([]);
    expect((await readTeamSeats(w.db, TEAM)).map((s) => s.row.user_id).sort()).toEqual([OWNER, MEMBER].sort());
    expect(await createSeatsOf(w.db)(MEMBER)).toEqual([{ teamId: TEAM, role: "member" }]);
  });

  // 手元のマシンの操作は、認可がプロジェクトを照らさず、ハンドラーがチームの席を読む
  it("子どもが自分のマシンを持っていても、見えないプロジェクトのセッションは、無いプロジェクトと同じ 404 で始められない", async () => {
    const w = setup();
    const start = async (who: Id<"usr">, project_id: string) => {
      const machine_id = newId("mch", w.clock);
      w.machine(machine_id, who);
      return w.call(human(who), "session_containers.create", { machine_id, project_id, repository: "acme/web" });
    };
    for (const hidden of [w.MISSING, w.SIBLINGS, PRJ, OTHER_PRJ]) expect(await start(w.CHILD, hidden)).toEqual(refusal(404, "not_found"));
    // 席のあるメンバーは、同じ呼び方でプロジェクトの照らしを通る
    expect(await start(MEMBER, PRJ)).not.toMatchObject({ reason: "not_found" });
  });

  it("席の行が誤って置かれても、子どもとして絞る", async () => {
    const w = setup();
    w.seat(TEAM, w.CHILD, "owner");
    expect(await createSeatsOf(w.db)(w.CHILD)).toEqual([]);
    expect(await w.listed(human(w.CHILD))).toEqual([w.OWN]);
    expect(await w.read(human(w.CHILD), "teams.get", { team_id: TEAM })).toMatchObject(refusal(404, "not_found"));
  });
});

describe("今の利用者の見え方", () => {
  it("持ち主とメンバーには、子どもの作品を含むチームのプロジェクトが見え、席の無い人と、ほかのチームの人には見えない", async () => {
    const w = setup();
    const all = [PRJ, w.OWN, w.SIBLINGS].sort();
    expect(await w.listed(human(OWNER))).toEqual(all);
    expect(await w.listed(human(MEMBER))).toEqual(all);
    expect(await w.listed(human(OUTSIDER))).toEqual([OTHER_PRJ]);
    const NEWCOMER = newId("usr", w.clock);
    expect(await createChildOf(w.db)(NEWCOMER)).toBeNull();
    expect(await w.listed(human(NEWCOMER))).toEqual([]);
    const create = OPERATIONS.find((op) => op.name === "teams.create")!;
    expect(await authorize(human(NEWCOMER), create, [{ name: "acme-new" }], w.deps.scope)).toMatchObject({ items: [{ decision: "allow" }] });
  });
});

import { HIDDEN_FROM_DELEGATION, LOCAL_READ_OPERATIONS, OPERATIONS, operationByName } from "@nd-factory/contracts/operations";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/authenticate.ts";
import { authorize, confirmationStageOf, visibleProjectIds, type AuthzDecision, type ItemAuthz } from "../src/authorize.ts";
import { createLogger } from "../src/log.ts";
import {
  delegationsCreate,
  machineRunsPull,
  projectsGet,
  projectsRename,
  questionsAnswer,
  sessionsCreate,
  reportsCreate,
  teamsRename,
} from "./fixtures/operations.ts";
import { fakeScope, seedWorld } from "./fakes/scope.ts";
import { fakeTable } from "./fakes/table.ts";

// 偽の表と偽の索引の上の偽の ScopeReader で判定を照らす。DynamoDB は呼ばない

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;

const OWNER = id("usr", 1);
const MEMBER = id("usr", 2);
const OUTSIDER = id("usr", 3);
const TEAM_A = id("team", 10);
const TEAM_B = id("team", 11);
const P_A = id("prj", 20); // チーム A に割り当て
const P_B = id("prj", 21); // チーム B に割り当て
const P_MISSING = id("prj", 22); // 無いプロジェクト
const P_MOVING = id("prj", 23); // チーム B からチーム A へ移す途中
const LANE = id("lane", 30);
const MACHINE = id("mch", 40);

const human = (userId: `usr_${string}`): Principal => ({ kind: "human", userId, cognitoSub: `cognito-${userId}`, sessionId: `session-${userId}`, boundAuthTime: "2026-11-20T00:00:00.000Z", authTime: 1_795_000_000 });
const delegation = (userId: `usr_${string}`, projectIds: `prj_${string}`[], operations: "read" | "run" | "manage" = "manage"): Principal => ({
  kind: "delegation",
  userId,
  delegationId: id("dlg", 50),
  scope: { projectIds, operations },
  clientName: "acme-agent",
});

function world() {
  const table = fakeTable();
  seedWorld(table, {
    seats: [
      { teamId: TEAM_A, userId: OWNER, role: "owner" },
      { teamId: TEAM_A, userId: MEMBER, role: "member" },
      { teamId: TEAM_B, userId: id("usr", 4), role: "owner" },
    ],
    projects: [
      { projectId: P_A, teamId: TEAM_A },
      { projectId: P_B, teamId: TEAM_B },
      { projectId: P_MOVING, teamId: TEAM_B, transferTo: TEAM_A },
    ],
  });
  return table;
}

const items = (decision: AuthzDecision): readonly ItemAuthz[] => {
  if (!("items" in decision)) throw new Error(`要求全体で断った: ${decision.reject}`);
  return decision.items;
};

const NOT_FOUND = { decision: "deny", status: 404, reason: "not_found" };

// 受け入れ条件 3（I2）
describe("authorize: 割り当ての外の主体には存在しないときと同じ答え", () => {
  it("席のチームに割り当てたプロジェクトの要素は allow で、役割を持つ", async () => {
    const table = world();
    const result = items(await authorize(human(OWNER), projectsGet, [{ project_id: P_A }], fakeScope(table)));
    expect(result).toEqual([{ decision: "allow", projectId: P_A, role: "owner" }]);
  });

  it("割り当ての外の要素は 404 not_found で、無いプロジェクトと同じ答えになり、見えるときの答えと違う", async () => {
    const table = world();
    const scope = fakeScope(table);
    const outside = items(await authorize(human(OUTSIDER), projectsGet, [{ project_id: P_A }], scope));
    const missing = items(await authorize(human(OWNER), projectsGet, [{ project_id: P_MISSING }], scope));
    const visible = items(await authorize(human(OWNER), projectsGet, [{ project_id: P_A }], scope));
    expect(outside).toEqual([NOT_FOUND]);
    expect(outside).toEqual(missing);
    expect(JSON.stringify(outside)).toBe(JSON.stringify(missing));
    expect(outside).not.toEqual(visible);
  });

  it("別のチームに割り当てたプロジェクトは、席を持つ人にも 404", async () => {
    const table = world();
    expect(items(await authorize(human(OWNER), projectsGet, [{ project_id: P_B }], fakeScope(table)))).toEqual([NOT_FOUND]);
  });

  it("見える要素と見えない要素が混ざると、見えない要素だけが 404", async () => {
    const table = world();
    const result = items(await authorize(human(MEMBER), projectsGet, [{ project_id: P_A }, { project_id: P_B }, { project_id: P_MISSING }], fakeScope(table)));
    expect(result).toEqual([{ decision: "allow", projectId: P_A, role: "member" }, NOT_FOUND, NOT_FOUND]);
  });

  it("見えない要素では役割の 403 を返さない（持ち主だけの操作でも 404）", async () => {
    const table = world();
    expect(items(await authorize(human(OUTSIDER), projectsRename, [{ project_id: P_A }], fakeScope(table)))).toEqual([NOT_FOUND]);
    expect(items(await authorize(human(MEMBER), projectsRename, [{ project_id: P_B }], fakeScope(table)))).toEqual([NOT_FOUND]);
  });

  it("見える要素でメンバーが持ち主だけの操作を呼ぶと 403 role_insufficient、持ち主は allow", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect(items(await authorize(human(MEMBER), projectsRename, [{ project_id: P_A }], scope))).toEqual([{ decision: "deny", status: 403, reason: "role_insufficient" }]);
    expect(items(await authorize(human(OWNER), projectsRename, [{ project_id: P_A }], scope))).toEqual([{ decision: "allow", projectId: P_A, role: "owner" }]);
  });

  it("ID の種類の頭が操作と合わない要素は 404", async () => {
    const table = world();
    expect(items(await authorize(human(OWNER), projectsGet, [{ project_id: id("team", 10) }, { project_id: "prj_x" }], fakeScope(table)))).toEqual([NOT_FOUND, NOT_FOUND]);
  });

  it("要素ごとの照らしは本体を強い整合で読む", async () => {
    const table = world();
    await authorize(human(OWNER), projectsGet, [{ project_id: P_A }], fakeScope(table));
    expect(table.reads.length).toBeGreaterThan(0);
    expect(table.reads.every((r) => r.consistent)).toBe(true);
  });
});

// 決定 14: 索引の遅れで、外した席や移した割り当てが見えない
describe("authorize: 席とプロジェクトを読むのは、要る要素があるときだけ（#3324）", () => {
  it.each([
    ["本人", human(OWNER)],
    ["委任", delegation(OWNER, [P_A])],
  ])("既にある対象を指さない要素は、席もプロジェクトも読まずに allow にする（%s）", async (_name, principal) => {
    const scope = fakeScope(world());
    expect(await authorize(principal, operationByName("machines.list")!, [{}], scope)).toEqual({ items: [{ decision: "allow", projectId: null, role: null }] });
    expect(scope.calls).not.toContain("seatsOf");
    expect(scope.calls).not.toContain("projectsOfTeams");
  });

  it("プロジェクトを指す要素がいくつあっても、席とプロジェクトは 1 回だけ読む", async () => {
    const scope = fakeScope(world());
    await authorize(human(OWNER), projectsGet, [{ project_id: P_A }, { project_id: P_B }, { project_id: P_A }], scope);
    expect(scope.calls.filter((name) => name === "seatsOf" || name === "projectsOfTeams")).toEqual(["seatsOf", "projectsOfTeams"]);
  });
});

describe("authorize: 索引に残った古い行で見せない", () => {
  it("索引に残った外した席（本体から消した）ではプロジェクトが見えない", async () => {
    const table = world();
    // 本体から席を消し、索引には残す
    table.remove("teams", { pk: `TEAM#${TEAM_A}`, sk: `SEAT#${MEMBER}` });
    const result = items(await authorize(human(MEMBER), projectsGet, [{ project_id: P_A }], fakeScope(table)));
    expect(result).toEqual([NOT_FOUND]);
    expect(await visibleProjectIds(human(MEMBER), fakeScope(table))).toEqual([]);
  });

  it("索引に残った移す前の割り当てでは、索引の値を信じる読み手でも見えない（要素ごとに本体を読む）", async () => {
    const table = world();
    // P_A を本体ではチーム B へ移し、索引にはチーム A のまま残す
    table.seed("projects", { pk: `PROJECT#${P_A}`, sk: "PROJECT", schema_version: 1, version: 2, project_id: P_A, current_team_id: TEAM_B });
    for (const scope of [fakeScope(table), fakeScope(table, { trustIndex: true })]) {
      expect(items(await authorize(human(OWNER), projectsGet, [{ project_id: P_A }], scope))).toEqual([NOT_FOUND]);
    }
  });

  it("永久にアーカイブしたプロジェクト（今の割り当てが無い）はだれにも見えない", async () => {
    const table = world();
    table.seed("projects", { pk: `PROJECT#${P_A}`, sk: "PROJECT", schema_version: 1, version: 2, project_id: P_A });
    expect(items(await authorize(human(OWNER), projectsGet, [{ project_id: P_A }], fakeScope(table, { trustIndex: true })))).toEqual([NOT_FOUND]);
  });
});

describe("authorize: 委任", () => {
  it("委任した人の集まりと委任の範囲の重なりだけが見える", async () => {
    const table = world();
    const scope = fakeScope(table);
    const result = items(await authorize(delegation(OWNER, [P_B, P_A]), projectsGet, [{ project_id: P_A }], scope));
    expect(result).toEqual([{ decision: "allow", projectId: P_A, role: "owner" }]);
    // 範囲の外は委任した人に見えても 404
    expect(items(await authorize(delegation(OWNER, [P_B]), projectsGet, [{ project_id: P_A }], scope))).toEqual([NOT_FOUND]);
    // 範囲が空の委任は、手元の会話を読む操作の外では要求全体で 403（決定 6）
    expect(await authorize(delegation(OWNER, []), projectsGet, [{ project_id: P_A }], scope)).toEqual({ reject: "scope_insufficient" });
  });

  it("委任した人がチームを外れた次の要求から見えない", async () => {
    const table = world();
    const scope = fakeScope(table);
    const principal = delegation(MEMBER, [P_A]);
    expect(items(await authorize(principal, projectsGet, [{ project_id: P_A }], scope))[0]).toMatchObject({ decision: "allow" });
    table.remove("teams", { pk: `TEAM#${TEAM_A}`, sk: `SEAT#${MEMBER}` });
    expect(items(await authorize(principal, projectsGet, [{ project_id: P_A }], scope))).toEqual([NOT_FOUND]);
  });

  it("人だけの操作は要求全体の 403 human_only で、読み手を呼ばない", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect(await authorize(delegation(OWNER, [P_A]), delegationsCreate, [{}], scope)).toEqual({ reject: "human_only" });
    expect(scope.calls).toEqual([]);
  });

  it("委任の種類が操作の印より弱いと要求全体の 403 scope_insufficient", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect(await authorize(delegation(OWNER, [P_A], "read"), reportsCreate, [{ project_id: P_A }], scope)).toEqual({ reject: "scope_insufficient" });
    expect(await authorize(delegation(OWNER, [P_A], "run"), projectsRename, [{ project_id: P_A }], scope)).toEqual({ reject: "scope_insufficient" });
    expect(items(await authorize(delegation(OWNER, [P_A], "run"), reportsCreate, [{ project_id: P_A }], scope))[0]).toMatchObject({ decision: "allow" });
  });

  it("要素だけ人だけのものは委任に 403 human_only、人には allow、見えない要素は 404 のまま", async () => {
    const table = world();
    const question = id("qst", 60);
    table.seed("decisions", { pk: `PROJECT#${P_A}`, sk: `QUESTION#${question}`, schema_version: 1, version: 1, human_only: true });
    table.seed("decisions", { pk: `PROJECT#${P_B}`, sk: `QUESTION#${question}`, schema_version: 1, version: 1, human_only: true });
    const scope = fakeScope(table);
    const item = { project_id: P_A, question_id: question };
    expect(items(await authorize(delegation(MEMBER, [P_A, P_B]), questionsAnswer, [item, { project_id: P_B, question_id: question }], scope))).toEqual([
      { decision: "deny", status: 403, reason: "human_only" },
      NOT_FOUND,
    ]);
    expect(items(await authorize(human(MEMBER), questionsAnswer, [item], scope))[0]).toMatchObject({ decision: "allow" });
  });
});

// 課題 #399 の受け入れ条件 9 の土台: 範囲の並びが 1 件以上ある委任の、今の要求全体の判定（requestReject）と範囲の内外を縛るリグレッションテスト。
// 範囲が空の委任を足りない読み出しだけ通す変更を入れても、範囲が 1 件以上ある委任の判定がこの表のまま変わらないことを確かめる
describe("authorize: 範囲の並びが 1 件以上ある委任の判定（リグレッション）", () => {
  const KINDS = ["read", "run", "manage"] as const;
  // 操作の表の印（委任の種類）ごとの作り物の操作。manage は持ち主だけの操作なので、持ち主の委任で呼ぶ
  const opsByKind = { read: projectsGet, run: reportsCreate, manage: projectsRename } as const;
  const RANK = { read: 0, run: 1, manage: 2 } as const;

  it("委任の種類が操作の印以上なら要求全体では断らず、足りなければ要求全体の 403 scope_insufficient（範囲の並びが 1 件でも 2 件でも同じ）", async () => {
    const table = world();
    for (const projectIds of [[P_A], [P_A, P_B]]) {
      for (const held of KINDS) {
        for (const required of KINDS) {
          const scope = fakeScope(table);
          const decision = await authorize(delegation(OWNER, projectIds, held), opsByKind[required], [{ project_id: P_A }], scope);
          if (RANK[held] >= RANK[required]) {
            // 範囲の内の見える要素は、委任の種類が足りれば allow（人の役割は委任した人のもの）
            expect(items(decision), `${held} の委任で ${required} の操作`).toEqual([{ decision: "allow", projectId: P_A, role: "owner" }]);
          } else {
            expect(decision, `${held} の委任で ${required} の操作`).toEqual({ reject: "scope_insufficient" });
            // 要求全体の拒みは、読み手を 1 回も呼ばずに返す
            expect(scope.calls).toEqual([]);
          }
        }
      }
    }
  });

  it("人だけの操作（印 always）は委任の種類によらず要求全体の 403 human_only で、読み手を呼ばない", async () => {
    const table = world();
    for (const held of KINDS) {
      for (const op of [delegationsCreate, sessionsCreate]) {
        const scope = fakeScope(table);
        expect(await authorize(delegation(OWNER, [P_A, P_B], held), op, [{}], scope), `${held} の委任で ${op.name}`).toEqual({ reject: "human_only" });
        expect(scope.calls).toEqual([]);
      }
    }
  });

  it("在ることも見せない操作は、委任の種類と範囲によらず要素ごとの 404 で、読み手を呼ばない", async () => {
    for (const held of KINDS) {
      for (const projects of [[], [P_A]]) {
        for (const name of HIDDEN_FROM_DELEGATION) {
          const scope = fakeScope(world());
          expect(await authorize(delegation(OWNER, projects, held), operationByName(name)!, [{}, {}], scope), `${held} の委任で ${name}`).toEqual({ items: [NOT_FOUND, NOT_FOUND] });
          expect(scope.calls).toEqual([]);
        }
      }
    }
  });

  it("利用者向けでない経路（手元のマシン向け）は、委任の種類によらず要求全体の 403 scope_insufficient", async () => {
    const table = world();
    for (const held of KINDS) {
      for (const op of [machineRunsPull]) {
        const scope = fakeScope(table);
        expect(await authorize(delegation(OWNER, [P_A], held), op, [{ project_id: P_A }], scope), `${held} の委任で ${op.name}`).toEqual({ reject: "scope_insufficient" });
        expect(scope.calls).toEqual([]);
      }
    }
  });

  it("要素だけ人だけの操作（印 per_item）は要求全体では断らず、要素ごとに判定する", async () => {
    const table = world();
    const question = id("qst", 61);
    table.seed("decisions", { pk: `PROJECT#${P_A}`, sk: `QUESTION#${question}`, schema_version: 1, version: 1, human_only: true });
    const decision = await authorize(delegation(MEMBER, [P_A], "run"), questionsAnswer, [{ project_id: P_A, question_id: question }], fakeScope(table));
    expect(items(decision)).toEqual([{ decision: "deny", status: 403, reason: "human_only" }]);
    // 委任の種類が足りなければ、要素を見る前に要求全体で断る
    expect(await authorize(delegation(MEMBER, [P_A], "read"), questionsAnswer, [{ project_id: P_A, question_id: question }], fakeScope(table))).toEqual({ reject: "scope_insufficient" });
  });

  it("範囲の内は委任した人に見える要素だけ allow、範囲の外は委任した人に見えても 404 not_found（要求全体では断らない）", async () => {
    const table = world();
    const scope = fakeScope(table);
    // OWNER にはチーム A の P_A だけが見える。範囲は P_B だけ → P_A は範囲の外
    expect(items(await authorize(delegation(OWNER, [P_B]), projectsGet, [{ project_id: P_A }], scope))).toEqual([NOT_FOUND]);
    // 範囲が P_A を含む → P_A は allow、範囲の中でも委任した人に見えない P_B と、無い P_MISSING は 404
    const mixed = items(await authorize(delegation(OWNER, [P_A, P_B, P_MISSING]), projectsGet, [{ project_id: P_A }, { project_id: P_B }, { project_id: P_MISSING }], scope));
    expect(mixed).toEqual([{ decision: "allow", projectId: P_A, role: "owner" }, NOT_FOUND, NOT_FOUND]);
    // 範囲の外は、書く操作でも持ち主だけの操作でも 404（403 で存在を明かさない）
    expect(items(await authorize(delegation(OWNER, [P_B]), projectsRename, [{ project_id: P_A }], scope))).toEqual([NOT_FOUND]);
  });

  it("委任の種類が足りていても、範囲の外・見えない要素に役割の 403 を返さず、見える要素でメンバーの持ち主だけの操作は 403 role_insufficient", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect(items(await authorize(delegation(MEMBER, [P_A]), projectsRename, [{ project_id: P_A }], scope))).toEqual([{ decision: "deny", status: 403, reason: "role_insufficient" }]);
    expect(items(await authorize(delegation(MEMBER, [P_B]), projectsRename, [{ project_id: P_A }], scope))).toEqual([NOT_FOUND]);
  });

  it("範囲の外の見えるプロジェクトは、見える集まりにも入らない（visibleProjectIds は範囲との重なりだけ）", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect(await visibleProjectIds(delegation(OWNER, [P_A, P_B]), scope)).toEqual([P_A]);
    expect(await visibleProjectIds(delegation(OWNER, [P_B]), scope)).toEqual([]);
  });
});

// 受け入れ条件 5（決定 6）: 範囲が空の委任（自分の手元のマシンだけを選んだ委任）は、手元の会話を読む 3 操作の外を呼べない
describe("authorize: ミッションの証明", () => {
  const mission = (userId: `usr_${string}`): Principal => ({ kind: "mission", userId, sessionId: id("ses", 60) });
  const REJECTED = { reject: "human_only" };
  const DENIED = { decision: "deny", status: 403, reason: "human_only" };
  // 期待は、人が読む操作の表から引く（操作の定義の印からは引かない）
  const table = readFileSync(new URL("../../contracts/test/fixtures/operations-table.md", import.meta.url), "utf8");
  const CLOSED = new Map([...table.matchAll(/^\| `([a-z_.]+)` \| (閉じる|要素ごと) \|/gm)].map((m) => [m[1]!, m[2]!]));
  const HUMAN_ONLY = OPERATIONS.filter((op) => op.humanOnly !== "never");

  it("期待の表は、設計のいつも閉じる 21 個と後から足した 45 個と、要素ごとに決める 7 個を持つ", () => {
    expect([...CLOSED.values()].filter((how) => how === "閉じる")).toHaveLength(66);
    // 後から足した閉じる操作。開発のセッションで変わった設定を本人が戻すもので、ミッションのセッションでできることを増やさないため（docs/nd-factory/mission-setting-plans.md の「会話の行と本人の「元に戻す」」）
    expect(CLOSED.get("setting_changes.revert")).toBe("閉じる");
    // 後から足した閉じる操作。本人のログインを預けるもので、本人だけがつなぐため（docs/nd-factory/mission-freedom.md と docs/nd-factory/connectors.md の「ログインの型」）
    expect(CLOSED.get("connections.login")).toBe("閉じる");
    // 後から足した閉じる操作。渡してよいかは、本人が中身と読める人を見て決めるものだから（docs/nd-factory/detail/development-start.md の「渡してよい印」）
    expect(CLOSED.get("development_confirmations.create")).toBe("閉じる");
    // 後から足した閉じる操作。AI が開発者モードを入れると、つないだタブの守りを自分で緩められるため（docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）
    expect(CLOSED.get("saas_developer_modes.update")).toBe("閉じる");
    // 後から足した閉じる操作。本人が「切断」を押したセッションでもつながるため（docs/nd-factory/detail/browser-choice.md の「守り」）
    expect(CLOSED.get("browser_connections.choose")).toBe("閉じる");
    // 後から足した閉じる操作。受け入れテストは人が始めるものだから（docs/nd-factory/human-checks.md の「テスト開始」）
    expect(CLOSED.get("acceptance_tests.start")).toBe("閉じる");
    // 後から足した閉じる操作。AI が、渡せなかったことを本人に見せずに片付けられるため（docs/nd-factory/detail/session-messages.md の「両方の会話での見え方」）
    expect(CLOSED.get("session_messages.dismiss")).toBe("閉じる");
    // 後から足した閉じる操作。鍵の分け方は本人だけが決めるため（docs/nd-factory/work-teams.md の「保存する形と操作」）
    for (const name of ["account_groups.create", "account_groups.update", "account_groups.delete"]) expect(CLOSED.get(name)).toBe("閉じる");
    // 後から足した閉じる操作。登録の解除と同じく、消すと戻せないため（docs/nd-factory/mission-freedom.md の K7）
    expect(CLOSED.get("machine_detaches.create")).toBe("閉じる");
    // 後から足した閉じる操作。一時停止は持ち主本人のログインだけが行うから（docs/nd-factory/session-pause.md の「サービスの側」）
    expect(CLOSED.get("session_containers.pause")).toBe("閉じる");
    expect(CLOSED.get("session_containers.unpause")).toBe("閉じる");
    // 後から足した閉じる操作。シークレットを別のプロジェクトへ渡すかは、持ち主本人だけが決めるため（docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）
    for (const name of ["secret_shares.create", "secret_shares.delete"]) expect(CLOSED.get(name)).toBe("閉じる");
    // 後から足した閉じる操作。ターミナルは持ち主本人のログインだけが開くから（docs/nd-factory/terminal-panel.md の「API の操作」）
    expect([CLOSED.get("session_terminals.open"), CLOSED.get("session_terminals.close")]).toEqual(["閉じる", "閉じる"]);
    // 後から足した閉じる操作。合言葉は本人だけが受け取り、消したデータも、公開の台帳に載った PC の名前も戻せないから（docs/nd-factory/local-environment.md の「見せる相手の範囲」「持ち主と寿命」）
    expect([CLOSED.get("local_envs.open"), CLOSED.get("local_envs.serve"), CLOSED.get("local_envs.remove")]).toEqual(["閉じる", "閉じる", "閉じる"]);
    // 後から足した閉じる操作。中継は持ち主本人のログインだけが開き、AI は 1 回分を読む操作を使うから（issues/3553/design.md の決定 5）
    expect([CLOSED.get("machine_status.open"), CLOSED.get("machine_status.close")]).toEqual(["閉じる", "閉じる"]);
    // 後から足した閉じる操作。本人がログインし、AI に渡る権限を見て確かめるものだから（docs/nd-factory/detail/secrets.md の「自動設定の操作と行」）
    for (const verb of ["create", "code", "target", "confirm", "cancel"]) expect(CLOSED.get(`cloud_setups.${verb}`)).toBe("閉じる");
    // 後から足した閉じる操作。本人の確かめを AI が済ませたり、手段を替えたりできると、確かめの意味が無くなるため（docs/nd-factory/mfa.md の「AI からは通せない」）
    expect([...CLOSED].filter(([name, how]) => name.startsWith("mfa_") && how === "閉じる")).toHaveLength(12);
    // 後から足した閉じる操作。道具の説明は相手が書いた文で、AI に読ませず、AI に認めさせないため（docs/nd-factory/connector-connections.md の「道具を認める操作」）
    expect([CLOSED.get("connection_tools.list"), CLOSED.get("connection_tools.accept")]).toEqual(["閉じる", "閉じる"]);
    // 後から足した閉じる操作。会社のドメインと使ってよい先は AI の書き込みを止める値なので、AI が自分で緩められないようにするため（docs/nd-factory/connector-connections.md の「チームの会社の操作」）
    expect(CLOSED.get("connector_companies.update")).toBe("閉じる");
    // 後から足した閉じる操作。認証するかは本人が決めることで、AI が代わりに断ると、本人に気づかれないまま作業が止まるため（docs/nd-factory/connector-auth-requests.md の「操作」）
    expect(CLOSED.get("connector_auth_requests.decline")).toBe("閉じる");
    // projects.create は、設計ではいつも閉じる操作だったが、分離の範囲の承認があり、見られる人が変わらない要素だけを通すようにした（docs/nd-factory/mission-setting-plans.md の「確定のカードを出さずに作るプロジェクト」）
    expect([...CLOSED].flatMap(([name, how]) => (how === "要素ごと" ? [name] : [])).toSorted()).toEqual(["connector_apps.create", "local_inputs.create", "projects.create", "session_containers.delete", "session_editors.close", "session_editors.extend", "session_editors.open"]);
    expect(HUMAN_ONLY.map((op) => op.name)).toEqual(expect.arrayContaining([...CLOSED.keys()]));
  });

  it.each(HUMAN_ONLY.map((op) => [op.name, CLOSED.get(op.name) ?? "開く", op] as const))("人に限る操作 %s は %s", async (_name, how, op) => {
    const scope = fakeScope(world());
    const decision = await authorize(mission(OWNER), op, [{}], scope);
    if (how === "閉じる") {
      expect(decision).toEqual(REJECTED);
      expect(scope.calls).toEqual([]);
    } else if (how === "要素ごと") expect(decision).toEqual({ items: [DENIED] });
    else expect(decision).toEqual(await authorize(human(OWNER), op, [{}], scope));
  });

  it.each([...CLOSED.keys()])("%s は、印を外すと本人と同じに通る（断っているのは印だけ）", async (name) => {
    // 追加認証の印も、別にミッションを断る
    const op = { ...operationByName(name)!, missionClosed: null, stepUp: false };
    const item = { project_id: P_A };
    const decision = await authorize(mission(OWNER), op, [item], fakeScope(world()));
    expect(items(decision)).toEqual([{ decision: "allow", projectId: P_A, role: "owner" }]);
  });

  it("人に限らない利用者向けの操作は、委任に見せない操作も含めて本人と同じ判定になる", async () => {
    const scope = fakeScope(world());
    for (const op of OPERATIONS.filter((o) => o.endpoint === "user" && o.humanOnly === "never")) {
      expect(await authorize(mission(OWNER), op, [{}, { project_id: P_B }], scope), op.name).toEqual(await authorize(human(OWNER), op, [{}, { project_id: P_B }], scope));
    }
  });

  it("要素ごとに決める操作は、閉じる要素だけを断り、見えない要素は 404 のまま", async () => {
    const scope = fakeScope(world(), { missionClosedItem: (item) => (item as { closed?: true }).closed === true });
    const op = operationByName("session_containers.delete")!;
    const targets = [{ project_id: P_A, closed: true }, { project_id: P_A }, { project_id: P_B, closed: true }];
    expect(items(await authorize(mission(OWNER), op, targets, scope))).toEqual([DENIED, { decision: "allow", projectId: P_A, role: "owner" }, NOT_FOUND]);
    expect(items(await authorize(human(OWNER), op, targets.slice(0, 1), scope))).toEqual([{ decision: "allow", projectId: P_A, role: "owner" }]);
  });

  it("見えるプロジェクトと役割は本人と同じで、手元のマシン向けの経路は呼べない", async () => {
    const scope = fakeScope(world());
    expect(await visibleProjectIds(mission(OWNER), scope)).toEqual([P_A]);
    expect(items(await authorize(mission(OUTSIDER), projectsGet, [{ project_id: P_A }], scope))).toEqual([NOT_FOUND]);
    expect(items(await authorize(mission(MEMBER), projectsRename, [{ project_id: P_A }], scope))).toEqual([{ decision: "deny", status: 403, reason: "role_insufficient" }]);
    expect(await authorize(mission(OWNER), machineRunsPull, [{}], scope)).toEqual({ reject: "scope_insufficient" });
  });
});

describe("authorize: 範囲が空の委任は LOCAL_READ_OPERATIONS の外を呼べない", () => {
  const emptyScope = (operations: "read" | "run" | "manage"): Principal => ({
    kind: "delegation",
    userId: OWNER,
    delegationId: id("dlg", 51),
    scope: { projectIds: [], operations, localMachines: true },
    clientName: "acme-agent",
  });
  const local = new Set<string>(LOCAL_READ_OPERATIONS);

  it("3 つの読み出しは要求全体では断らず、今の判定へ進む", async () => {
    for (const name of LOCAL_READ_OPERATIONS) {
      const op = operationByName(name);
      expect(op, name).toBeDefined();
      const decision = await authorize(emptyScope("read"), op!, [{}], fakeScope(world()));
      expect("reject" in decision, name).toBe(false);
    }
  });

  it("空なのにフラグの無い委任（作れない形）は、3 つの読み出しも断る", async () => {
    const noFlag: Principal = { kind: "delegation", userId: OWNER, delegationId: id("dlg", 52), scope: { projectIds: [], operations: "read" }, clientName: "acme-agent" };
    for (const name of LOCAL_READ_OPERATIONS) {
      expect(await authorize(noFlag, operationByName(name)!, [{}], fakeScope(world())), name).toEqual({ reject: "scope_insufficient" });
    }
  });

  it("操作の表のほかの全操作を表から並べて呼ぶと、在ることも見せない操作のほかは、どれも 403 scope_insufficient（種類が manage でも）", async () => {
    const hidden = new Set<string>(HIDDEN_FROM_DELEGATION);
    const others = OPERATIONS.filter((op) => !local.has(op.name) && !hidden.has(op.name));
    expect(others.length).toBeGreaterThan(0);
    for (const held of ["read", "run", "manage"] as const) {
      for (const op of others) {
        const scope = fakeScope(world());
        expect(await authorize(emptyScope(held), op, [{}], scope), `${held} の委任で ${op.name}`).toEqual({ reject: "scope_insufficient" });
        // 要求全体の拒みは読み手を呼ばない
        expect(scope.calls).toEqual([]);
      }
    }
  });
});

describe("authorize: 割り当てを移す途中（I2 の例外）", () => {
  it("移す先のチームの持ち主は、名前だけを読む操作の要素だけ通る", async () => {
    const table = world();
    const scope = fakeScope(table, { nameOnlyOperations: ["projects.get"] });
    expect(items(await authorize(human(OWNER), projectsGet, [{ project_id: P_MOVING }], scope))).toEqual([{ decision: "allow", projectId: P_MOVING, role: "owner" }]);
    expect(items(await authorize(human(OWNER), projectsRename, [{ project_id: P_MOVING }], scope))).toEqual([NOT_FOUND]);
    // 移す先のチームのメンバーと、移さないプロジェクトには効かない
    expect(items(await authorize(human(MEMBER), projectsGet, [{ project_id: P_MOVING }], scope))).toEqual([NOT_FOUND]);
    expect(items(await authorize(human(OWNER), projectsGet, [{ project_id: P_B }], scope))).toEqual([NOT_FOUND]);
  });

  it("移す先のチームの持ち主の委任には、委任の範囲に入れても通さない", async () => {
    const table = world();
    const scope = fakeScope(table, { nameOnlyOperations: ["projects.get"] });
    expect(items(await authorize(delegation(OWNER, [P_MOVING]), projectsGet, [{ project_id: P_MOVING }], scope))).toEqual([NOT_FOUND]);
  });

  it("読み手がほかのプロジェクトの移す先を返しても通さない", async () => {
    const scope = { ...fakeScope(world()), transferTargetOf: async () => ({ projectId: P_MOVING, toTeamId: TEAM_A }) };
    expect(items(await authorize(human(OWNER), projectsGet, [{ project_id: P_B }, { project_id: P_MOVING }], scope))).toEqual([NOT_FOUND, { decision: "allow", projectId: P_MOVING, role: "owner" }]);
  });
});

describe("authorize: チームと本人の対象", () => {
  it("委任がチームを指す読み出しは、読み手が返したほかのチームのプロジェクトを数えない", async () => {
    const scope = { ...fakeScope(world()), projectsOfTeams: async () => [{ projectId: P_A, teamId: TEAM_A }, { projectId: P_B, teamId: TEAM_B }] };
    expect(items(await authorize(delegation(OWNER, [P_A]), operationByName("usage.get")!, [{ team_id: TEAM_A }], scope))).toEqual([{ decision: "allow", projectId: null, role: "owner" }]);
  });

  it("チームの操作は席で判定し、席の無いチームは 404、メンバーの持ち主だけの操作は 403", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect(items(await authorize(human(OWNER), teamsRename, [{ team_id: TEAM_A }], scope))).toEqual([{ decision: "allow", projectId: null, role: "owner" }]);
    expect(items(await authorize(human(OWNER), teamsRename, [{ team_id: TEAM_B }], scope))).toEqual([NOT_FOUND]);
    expect(items(await authorize(human(MEMBER), teamsRename, [{ team_id: TEAM_A }], scope))).toEqual([{ decision: "deny", status: 403, reason: "role_insufficient" }]);
  });

  it("使える量の読み出しはチームの ID で指し、席で判定する（席の無いチームと席を持たない人は 404）", async () => {
    const table = world();
    const scope = fakeScope(table);
    for (const name of ["usage.get"]) {
      const op = operationByName(name)!;
      expect(items(await authorize(human(MEMBER), op, [{ team_id: TEAM_A }], scope))).toEqual([{ decision: "allow", projectId: null, role: "member" }]);
      expect(items(await authorize(human(MEMBER), op, [{ team_id: TEAM_B }], scope))).toEqual([NOT_FOUND]);
      expect(items(await authorize(human(OUTSIDER), op, [{ team_id: TEAM_A }], scope))).toEqual([NOT_FOUND]);
    }
  });

  it("委任は、チームに今割り当てたプロジェクトが全部委任の範囲に入るときだけチームを指す読み出しを通し、範囲の外があれば 404", async () => {
    const table = fakeTable();
    const P_A2 = id("prj", 24); // チーム A に割り当てた 2 つ目
    seedWorld(table, {
      seats: [
        { teamId: TEAM_A, userId: MEMBER, role: "member" },
        { teamId: TEAM_B, userId: OWNER, role: "owner" },
      ],
      projects: [
        { projectId: P_A, teamId: TEAM_A },
        { projectId: P_A2, teamId: TEAM_A },
        { projectId: P_B, teamId: TEAM_B },
      ],
    });
    const scope = fakeScope(table);
    for (const name of ["usage.get"]) {
      const op = operationByName(name)!;
      // 1 つのプロジェクトに絞った委任は、範囲の外のプロジェクトも割り当てたチームを読めない
      expect(items(await authorize(delegation(MEMBER, [P_A], "read"), op, [{ team_id: TEAM_A }], scope))).toEqual([NOT_FOUND]);
      // 範囲がチームのプロジェクトの全部を覆えば、席で判定する
      expect(items(await authorize(delegation(MEMBER, [P_A, P_A2], "read"), op, [{ team_id: TEAM_A }], scope))).toEqual([{ decision: "allow", projectId: null, role: "member" }]);
      // 席の無いチームは、範囲によらず 404
      expect(items(await authorize(delegation(MEMBER, [P_A, P_A2, P_B], "read"), op, [{ team_id: TEAM_B }], scope))).toEqual([NOT_FOUND]);
    }
  });

  it("委任は、プロジェクトを今 1 件も割り当てていないチームを指す読み出しを、席があっても 404 にする（本人は席で通す）", async () => {
    const table = fakeTable();
    // MEMBER はチーム A・B に席を持つ。チーム A にはプロジェクトを割り当てていない
    seedWorld(table, {
      seats: [
        { teamId: TEAM_A, userId: MEMBER, role: "member" },
        { teamId: TEAM_B, userId: MEMBER, role: "member" },
      ],
      projects: [{ projectId: P_B, teamId: TEAM_B }],
    });
    const scope = fakeScope(table);
    for (const name of ["usage.get"]) {
      const op = operationByName(name)!;
      // チーム B のプロジェクトだけに絞った委任は、プロジェクトが 0 件のチーム A を読めない
      expect(items(await authorize(delegation(MEMBER, [P_B], "read"), op, [{ team_id: TEAM_A }], scope))).toEqual([NOT_FOUND]);
      expect(items(await authorize(delegation(MEMBER, [P_B], "read"), op, [{ team_id: TEAM_B }], scope))).toEqual([{ decision: "allow", projectId: null, role: "member" }]);
      expect(items(await authorize(human(MEMBER), op, [{ team_id: TEAM_A }], scope))).toEqual([{ decision: "allow", projectId: null, role: "member" }]);
    }
  });

  it("本人の対象は本人だけが見え、ほかの人は 404", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect(items(await authorize(human(MEMBER), projectsGet, [{ user_id: MEMBER }], scope))[0]).toMatchObject({ decision: "allow" });
    expect(items(await authorize(human(MEMBER), projectsGet, [{ user_id: OWNER }], scope))).toEqual([NOT_FOUND]);
  });
});

describe("authorize: 手元のマシン・DB セットアップ関数・GitHub・見回り", () => {
  it("手元のマシンは自分に割り当てた実行のプロジェクトだけ", async () => {
    const table = world();
    const machine: Principal = { kind: "machine", userId: OWNER, machineId: MACHINE };
    const scope = fakeScope(table, { lanes: [{ laneId: LANE, projectId: P_A, machineId: MACHINE }] });
    expect(await visibleProjectIds(machine, scope)).toEqual([P_A]);
    expect(items(await authorize(machine, machineRunsPull, [{ project_id: P_A }], scope))).toEqual([{ decision: "allow", projectId: P_A, role: null }]);
    expect(items(await authorize(machine, machineRunsPull, [{ project_id: P_B }], scope))).toEqual([NOT_FOUND]);
    expect(await authorize(machine, projectsGet, [{ project_id: P_A }], scope)).toEqual({ reject: "scope_insufficient" });
  });

  it("DB セットアップ関数は呼び出しで渡されたプロジェクトだけが見え、操作の表の操作を呼べない", async () => {
    const table = world();
    const prep: Principal = { kind: "db_prep", projectId: P_A, prepId: "prep-1" };
    expect(await visibleProjectIds(prep, fakeScope(table))).toEqual([P_A]);
    expect(await authorize(prep, machineRunsPull, [{ project_id: P_A }], fakeScope(table))).toEqual({ reject: "scope_insufficient" });
    expect(await authorize(prep, projectsGet, [{ project_id: P_A }], fakeScope(table))).toEqual({ reject: "scope_insufficient" });
  });

  it("まだ結んでいない人は sessions.create だけを通り、見えるプロジェクトを持たない", async () => {
    const table = world();
    const newcomer: Principal = { kind: "newcomer", login: { cognitoSub: "cognito-sub-new", username: "google_cognito-sub-new", sessionId: "session-1", idp: "google", subject: "1234567890", authTime: 0, accountLabel: null, emailVerified: false } };
    expect(await visibleProjectIds(newcomer, fakeScope(table))).toEqual([]);
    expect(items(await authorize(newcomer, sessionsCreate, [{}], fakeScope(table)))).toEqual([{ decision: "allow", projectId: null, role: null }]);
    // 手元の Chrome のつないだタブからは、ログインを本人に結べない
    expect(await authorize({ ...newcomer, isAgent: true }, sessionsCreate, [{}], fakeScope(table))).toEqual({ reject: "human_only" });
    expect(await authorize(newcomer, projectsGet, [{ project_id: P_A }], fakeScope(table))).toEqual({ reject: "scope_insufficient" });
  });

  it("GitHub と見回りは利用者向けの操作を要求全体で断られる", async () => {
    const table = world();
    for (const principal of [{ kind: "github" }, { kind: "patrol" }] as Principal[]) {
      expect(await authorize(principal, projectsGet, [{ project_id: P_A }], fakeScope(table))).toEqual({ reject: "scope_insufficient" });
    }
  });
});

describe("authorize: 読み手の失敗とログ", () => {
  it("読み手の失敗は投げる（呼び手が 503 unavailable にする）", async () => {
    const table = world();
    await expect(authorize(human(OWNER), projectsGet, [{ project_id: P_A }], fakeScope(table, { fail: new Error("down") }))).rejects.toThrow("down");
  });

  it("ログは操作の名前・要素の数・拒んだ数と理由だけで、プロジェクトの ID を出さない", async () => {
    const table = world();
    const lines: string[] = [];
    const log = createLogger({ request_id: "req-1", fn: "api", endpoint: "user" }, (l) => lines.push(l));
    await authorize(human(MEMBER), projectsGet, [{ project_id: P_A }, { project_id: P_B }], fakeScope(table), log);
    const record = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    expect(record).toMatchObject({ operation: "projects.get", items: 2, denied: 1, reasons: ["not_found"] });
    expect(lines.join("\n")).not.toContain(P_A);
    expect(lines.join("\n")).not.toContain(P_B);
  });
});

describe("visibleProjectIds", () => {
  it("人は席を持つチームに今割り当てたプロジェクト、委任はその範囲との重なり", async () => {
    const table = world();
    const scope = fakeScope(table);
    expect([...(await visibleProjectIds(human(OWNER), scope))].sort()).toEqual([P_A].sort());
    expect(await visibleProjectIds(human(OUTSIDER), scope)).toEqual([]);
    expect(await visibleProjectIds(delegation(OWNER, [P_A, P_B, P_A]), scope)).toEqual([P_A]);
  });

  it("読み手の失敗を投げる", async () => {
    const table = world();
    await expect(visibleProjectIds(human(OWNER), fakeScope(table, { fail: new Error("down") }))).rejects.toThrow("down");
  });
});

// 人の確定の段階（docs/nd-factory/detail/api.md の「人の確定の段階」と「委任に確定を開かない扱い」）
describe("人の確定の段階", () => {
  it.each([
    ["ai", "ai"],
    ["human", "human"],
    [undefined, "human"],
    ["", "human"],
    ["AI", "human"],
    ["production", "human"],
  ] as const)("環境変数の値 %j は段階 %s", (value, stage) => {
    expect(confirmationStageOf(value)).toBe(stage);
  });

  it.each(["ai", "human", undefined] as const)("段階 %s でも、委任の人だけの操作は 403 human_only、人は通す", async (stage) => {
    const table = world();
    expect(await authorize(delegation(OWNER, [P_A]), delegationsCreate, [{}], fakeScope(table), undefined, stage)).toEqual({ reject: "human_only" });
    expect(await authorize(human(OWNER), delegationsCreate, [{}], fakeScope(table), undefined, stage)).not.toHaveProperty("reject");
  });

  it.each(["ai", "human", undefined] as const)("段階 %s でも、委任の人だけの要素は 403 human_only、人は通す", async (stage) => {
    const table = world();
    const question = id("qst", 62);
    table.seed("decisions", { pk: `PROJECT#${P_A}`, sk: `QUESTION#${question}`, schema_version: 1, version: 1, human_only: true });
    const item = { project_id: P_A, question_id: question };
    expect(items(await authorize(delegation(MEMBER, [P_A]), questionsAnswer, [item], fakeScope(table), undefined, stage))).toEqual([
      { decision: "deny", status: 403, reason: "human_only" },
    ]);
    expect(items(await authorize(human(MEMBER), questionsAnswer, [item], fakeScope(table), undefined, stage))[0]).toMatchObject({ decision: "allow" });
  });
});

describe("authorize: つないだタブ", () => {
  const closed = { ...projectsGet, closedInTab: true } as typeof projectsGet;
  const mission: Principal = { kind: "mission", userId: OWNER, sessionId: id("ses", 60) };

  it("つないだタブから呼べない操作は、タブの印のある主体だけを要求全体の 403 human_only で断る", async () => {
    const agent = { ...human(OWNER), developer: { kind: "agent", connectionId: id("bcn", 1), sessionId: id("ses", 61) } } as Principal;
    for (const principal of [{ ...mission, isTab: true } as Principal, agent]) {
      expect(await authorize(principal, closed, [{ project_id: P_A }], fakeScope(world()))).toEqual({ reject: "human_only" });
    }
    for (const principal of [mission, human(OWNER)]) {
      expect(await authorize(principal, closed, [{ project_id: P_A }], fakeScope(world()))).not.toHaveProperty("reject");
    }
  });

  it("利用者向けでない経路は、人もミッションも要求全体の 403 scope_insufficient", async () => {
    for (const principal of [mission, human(OWNER)]) {
      expect(await authorize(principal, machineRunsPull, [{ project_id: P_A }], fakeScope(world()))).toEqual({ reject: "scope_insufficient" });
    }
  });

  it("範囲もフラグも無い委任は、手元の会話を読む操作でも要求全体の 403 scope_insufficient", async () => {
    for (const name of LOCAL_READ_OPERATIONS) {
      expect(await authorize(delegation(OWNER, []), operationByName(name)!, [{}], fakeScope(world())), name).toEqual({ reject: "scope_insufficient" });
    }
  });

  it("委任の種類の無い操作は、人だけの印が無くても要求全体の 403 human_only", async () => {
    const op = { ...projectsGet, delegationKind: null } as unknown as typeof projectsGet;
    expect(await authorize(delegation(OWNER, [P_A]), op, [{ project_id: P_A }], fakeScope(world()))).toEqual({ reject: "human_only" });
  });
});

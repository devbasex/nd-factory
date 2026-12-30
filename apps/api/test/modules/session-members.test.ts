import { heartbeatResponse, type SessionMembersAsk } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, machineKey, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { invitationCodec, seatCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, loginCodec, loginLinkCodec, loginSubjectCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { sessionMembers } from "../../src/modules/local/session-members.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import * as beatHarness from "./machine-harness.ts";
import { human, INC, linkGithub, MCH, MEMBER, MEMBER_MCH, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// セッションに渡すチームのメンバーの一覧（docs/nd-factory/detail/session-claude.md の「チームのメンバーの一覧」。#3608）

const AT = "2026-12-01T00:00:00.000Z";
const BASE = { schema_version: 1, version: 1, incarnation: INC } as const;
const SECOND = `ses_${uuid(0x3608)}` as Id<"ses">;
const NONE: SessionMembersAsk = { held: [] };

type World = ReturnType<typeof world>;
const machineOf = (w: World, user_id: Id<"usr"> = OWNER, machine_id: Id<"mch"> = MCH) => w.table.row("local", machineKey({ user_id, machine_id })) as unknown as MachineRow;
const versionOf = (w: World, user_id?: Id<"usr">, machine_id?: Id<"mch">): number => machineOf(w, user_id, machine_id).members_version ?? 0;
// マシンの API の関数に許した表と操作だけで読む
const listed = (w: World, ask: SessionMembersAsk = NONE) => sessionMembers(grantedDb(w.db), machineOf(w), ask);

const setup = (options: Parameters<typeof world>[0] = {}) => {
  const w = world(options);
  w.session();
  linkGithub(w.table, "1001", OWNER);
  linkGithub(w.table, "1002", MEMBER);
  linkGithub(w.table, "9009", OUTSIDER);
  return w;
};

describe("一覧に入る人", () => {
  it("チームに席を持つ人のつないだ ID だけが入り、つないでいない人は人数だけを数える", async () => {
    const w = setup();
    w.seat(TEAM, `usr_${uuid(0x77)}`, "member");
    expect(await listed(w)).toEqual([{ session_id: SES, version: 0, members: { github_user_ids: ["1001", "1002"], unlinked: 1 } }]);
  });

  it("招待中の人は入らず、人数にも数えない", async () => {
    const w = setup();
    expect(await w.call(human(OWNER), "invitations.create", { team_id: TEAM, email: "guest@example.com", role: "member" })).toMatchObject({ ok: true });
    expect(await listed(w)).toMatchObject([{ members: { github_user_ids: ["1001", "1002"], unlinked: 0 } }]);
  });

  it("席を外れた人は入らない", async () => {
    const w = setup();
    expect(await w.read(human(OWNER), "seats.delete", { team_id: TEAM, user_id: MEMBER, version: 1 })).toMatchObject({ ok: true });
    expect(await listed(w)).toMatchObject([{ members: { github_user_ids: ["1001"], unlinked: 0 } }]);
  });

  it("プロジェクトを移すと、今のチームの一覧になる", async () => {
    const w = setup();
    w.seat(OTHER_TEAM, OWNER, "member");
    w.project(PRJ, OTHER_TEAM);
    expect(await listed(w)).toMatchObject([{ members: { github_user_ids: ["1001", "9009"], unlinked: 0 } }]);
  });

  it("今のチームに席の無い人のセッションには、ID も人数も渡さない", async () => {
    const w = setup();
    w.project(PRJ, OTHER_TEAM);
    expect(await listed(w)).toEqual([{ session_id: SES, version: 0, members: null }]);
  });

  it("どのチームにも割り当てていないプロジェクトのセッションには、渡さない", async () => {
    const w = setup();
    w.project(PRJ, TEAM, { current_team_id: undefined });
    expect(await listed(w)).toMatchObject([{ members: null }]);
  });

  it("止まっているセッションの分は返さない", async () => {
    const w = setup();
    w.session({ state: "stopped" });
    expect(await listed(w)).toEqual([]);
  });
});

describe("版と、返すセッション", () => {
  it("版の同じセッションの分は返さず、持っていないセッションの分だけを返す", async () => {
    const w = setup();
    w.session({ session_id: SECOND });
    expect((await listed(w, { held: [{ session_id: SES, version: 0 }] })).map(({ session_id }) => session_id)).toEqual([SECOND]);
  });

  it("確かめ直しを求めれば、版が同じでも読み直して返す", async () => {
    const w = setup();
    expect(await listed(w, { held: [{ session_id: SES, version: 0 }], confirm: true })).toEqual([{ session_id: SES, version: 0, members: { github_user_ids: ["1001", "1002"], unlinked: 0 } }]);
  });

  it("版が上がれば、持っているセッションの分も返す", async () => {
    const w = setup();
    await w.read(human(OWNER), "seats.delete", { team_id: TEAM, user_id: MEMBER, version: 1 });
    expect(await listed(w, { held: [{ session_id: SES, version: 0 }] })).toEqual([{ session_id: SES, version: 1, members: { github_user_ids: ["1001"], unlinked: 0 } }]);
  });
});

const projectVersion = (w: World) => w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" })?.["version"];

/** OWNER の、もう 1 つのログイン（GitHub 以外も）を外す */
async function unlink(w: World, idp: "github" | "google") {
  const login = { ...BASE, user_id: OWNER, idp, subject: "2002", cognito_sub: "sub-second", bound_auth_time: AT } as const;
  w.table.seed("users", writeRow(loginCodec, { ...login, linked_at: AT, email_verified: true }));
  w.table.seed("users", writeRow(loginSubjectCodec, login));
  w.table.seed("users", writeRow(cognitoSubjectCodec, { ...login, cognito_username: "second" }));
  w.table.seed("users", writeRow(userCodec, { ...BASE, user_id: OWNER, login_count: 2, display_name: "acme-dev", created_at: AT }));
  return await w.call(human(OWNER), "logins.delete", { idp, subject: "2002", bound_auth_time: AT });
}

/** 認可コードの交換が済んだ流れを確定して、OWNER に GitHub をつなぐ */
async function link(w: World) {
  const at = Date.parse(w.clock.iso());
  const { sessionId, cognitoSub, boundAuthTime } = human(OWNER) as Extract<ReturnType<typeof human>, { kind: "human" }>;
  w.table.seed(
    "users",
    writeRow(loginLinkCodec, {
      ...BASE, link_id: uuid(0x11), state: "verified", created_at: AT, user_id: OWNER, session_sub: cognitoSub, session_id: sessionId, session_bound_auth_time: boundAuthTime, idp: "github",
      candidate_sub: "sub-new", candidate_username: "github_new", candidate_idp: "github", candidate_subject: "3003", candidate_auth_time: AT, account_label: "ops@example.com",
      expires_at: new Date(at + 60_000).toISOString(), expire_at: Math.floor(at / 1000) + 600,
    }),
  );
  return await w.call(human(OWNER), "logins.create", { state: uuid(0x11), confirm: true });
}

/** プロジェクトを OTHER_TEAM へ移す */
async function transfer(w: World) {
  w.session({ state: "stopped" });
  w.seat(OTHER_TEAM, OWNER, "member");
  const { item } = await w.call(human(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: projectVersion(w) });
  return await w.read(human(OUTSIDER), "project_transfers.accept", { transfer_id: item["transfer_id"], team_id: OTHER_TEAM, version: projectVersion(w) });
}

/** OUTSIDER が、TEAM への招待を受ける */
async function join(w: World) {
  const invitation_id = `inv_${uuid(0x22)}` as Id<"inv">;
  const expires_at = new Date(Date.parse(w.clock.iso()) + 86_400_000).toISOString();
  w.table.seed("teams", writeRow(invitationCodec, { ...BASE, invitation_id, team_id: TEAM, email: "ops@example.com", role: "member", created_by: OWNER, created_at: AT, expires_at }));
  w.table.seed("users", writeRow(loginCodec, { ...BASE, user_id: OUTSIDER, idp: "github", subject: "9009", cognito_sub: "sub-github-9009", bound_auth_time: AT, linked_at: AT, account_label: "ops@example.com", email_verified: true }));
  return await w.call(human(OUTSIDER), "invitations.accept", { team_id: TEAM, invitation_id });
}

describe("版を上げる操作", () => {
  const cognito = { getUser: async () => ({ sub: "sub-new", emailVerified: true }) } as never;
  // 名前・操作。どれも、残る OWNER と、同じチームか外れた MEMBER のマシンの版を 1 上げる
  const RAISES: [string, (w: World) => Promise<unknown>][] = [
    ["招待を受けて入る", join],
    ["席を外される", (w) => w.read(human(OWNER), "seats.delete", { team_id: TEAM, user_id: MEMBER, version: 1 })],
    ["自分で席を外れる", (w) => w.read(human(MEMBER), "seats.leave", { team_id: TEAM })],
    ["退会する", (w) => w.call(human(MEMBER), "users.delete", { version: 1 })],
    ["GitHub をつなぐ", link],
    ["GitHub を外す", (w) => unlink(w, "github")],
    ["プロジェクトをほかのチームへ移す", transfer],
    ["プロジェクトを永久にアーカイブする", (w) => (w.session({ state: "stopped" }), w.read(human(OWNER), "projects.archive", { project_id: PRJ, version: projectVersion(w) }))],
  ];

  it.each(RAISES)("%sと、チームの人と外れた人のマシンの版が上がる", async (name, change) => {
    const w = setup({ cognito: name === "GitHub をつなぐ" ? cognito : { getUser: async () => null } });
    expect(await change(w)).toMatchObject({ ok: true });
    expect([versionOf(w), versionOf(w, MEMBER, MEMBER_MCH)]).toEqual([1, 1]);
  });

  const KEEPS: [string, (w: World) => Promise<unknown>, object][] = [
    ["GitHub でないログインを外した", (w) => unlink(w, "google"), { ok: true }],
    ["断られた", (w) => w.read(human(OWNER), "seats.delete", { team_id: TEAM, user_id: MEMBER, version: 9 }), refusal(409, "version_mismatch")],
  ];

  it.each(KEEPS)("%s操作では、版は上がらない", async (_name, change, result) => {
    const w = setup();
    expect(await change(w)).toMatchObject(result);
    expect(versionOf(w)).toBe(0);
  });
});

describe("ハートビートの session_members", () => {
  const { bodyOf, heartbeatBody, newEnv, send } = beatHarness;

  // unreadable が真なら、チームの席の一覧を読めない表にする
  async function beating({ unreadable = false } = {}) {
    const e = await newEnv();
    const owner = beatHarness.OWNER;
    e.table.seed("projects", writeRow(projectCodec, { ...BASE, project_id: PRJ, name: "acme-web", current_team_id: TEAM, running_sprints: 0, gh_token_generation: 0, created_at: AT }));
    e.table.seed("teams", writeRow(seatCodec, { ...BASE, team_id: TEAM, user_id: owner, role: "owner", added_at: AT }));
    e.table.seed("users", writeRow(loginCodec, { ...BASE, user_id: owner, idp: "github", subject: "1001", cognito_sub: "sub-github", bound_auth_time: AT, linked_at: AT, account_label: "ops@example.com", email_verified: true }));
    e.table.seed("local", writeRow(sessionContainerCodec, { ...BASE, machine_id: beatHarness.MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT }));
    // 読んだ行の鍵。要求の proof の行は、鍵が要求ごとに違うので比べない
    const reads: string[] = [];
    const db: typeof e.deps.db = {
      ...e.deps.db,
      get: async (table, key, ...rest) => (reads.push(`${table} ${key.pk} ${key.sk}`), await e.deps.db.get(table, key, ...rest)),
      query: async (table, key, ...rest) => {
        const sort = key.sort?.op === "begins_with" ? key.sort.value : "";
        if (unreadable && table === "teams" && sort === "SEAT#") throw new Error("作り物の失敗");
        reads.push(`${table} ${String(key.partition.value)} ${sort}`);
        return await e.deps.db.query(table, key, ...rest);
      },
    };
    const handler = createMachineHandler({ ...e.deps, db }, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null }));
    const response = async (over: object) => {
      reads.length = 0;
      const sent = await send({ ...e, handler }, { body: heartbeatBody({ ...over }, e.key) });
      expect(sent.statusCode).toBe(200);
      return { body: bodyOf(sent), reads: reads.filter((read) => !read.startsWith("local PROOF#")).sort() };
    };
    return response;
  }

  it("持っていなければ、数値の ID・人数・版だけを返し、呼び名とメールアドレスを入れない", async () => {
    const { body } = await (await beating())({ session_members: NONE });
    expect(body["session_members"]).toEqual([{ session_id: SES, version: 0, members: { github_user_ids: ["1001"], unlinked: 0 } }]);
    expect(heartbeatResponse.parse(body).session_members).toEqual(body["session_members"]);
  });

  it("求めない nd ランタイムには載せない", async () => {
    expect((await (await beating())({})).body).not.toHaveProperty("session_members");
  });

  it("版が同じなら、求めないときより読み取りが増えない", async () => {
    const plain = await (await beating())({});
    const same = await (await beating())({ session_members: { held: [{ session_id: SES, version: 0 }] } });
    expect(same.body).not.toHaveProperty("session_members");
    expect(same.reads).toEqual(plain.reads);
  });

  it("一時停止の間は載せない", async () => {
    expect((await (await beating())({ paused: true, session_members: NONE })).body).not.toHaveProperty("session_members");
  });

  it("読めなければ、空の一覧でなく項目ごと載せない", async () => {
    expect((await (await beating({ unreadable: true }))({ session_members: { held: [], confirm: true } })).body).not.toHaveProperty("session_members");
  });
});

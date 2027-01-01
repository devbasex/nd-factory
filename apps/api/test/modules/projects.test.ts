import { generateKeyPairSync, verify } from "node:crypto";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec } from "@nd-factory/contracts/rows/users";
import type { AuthSetup, Principal } from "@nd-factory/core/auth";
import { visibleProjectIds } from "@nd-factory/core/authorize";
import { createClock } from "@nd-factory/core/clock";
import { putIfAbsent, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Row } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createGithubApp } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { GITHUB_FLOW_TTL_MS } from "../../src/modules/projects/installations.ts";
import { createPrivateRepositoryCheck } from "../../src/modules/secrets/delivery.ts";

// 振り分け（認可・全部か無か・確定）と本物のハンドラーを、偽の表と偽の GitHub の上で動かす。AWS と GitHub には触れない

const T0 = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const team = (n: number) => `team_${uuid(n)}` as Id<"team">;
const usr = (n: number) => `usr_${uuid(n)}` as Id<"usr">;
const NO_PROJECT = `prj_${uuid(0xdead)}` as Id<"prj">;
const [OWNER, MEMBER, OUTSIDER, SECOND_OWNER] = [usr(1), usr(2), usr(3), usr(4)];
const [TEAM, OTHER_TEAM] = [team(1), team(2)];

const human = (userId: Id<"usr">, sessionId = "session-1"): Principal => ({ kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId, boundAuthTime: AT, authTime: 1 });
const delegation = (userId: Id<"usr">, projectIds: Id<"prj">[]): Principal => ({ kind: "delegation", userId, delegationId: `dlg_${uuid(9)}` as Id<"dlg">, scope: { projectIds, operations: "manage" }, clientName: "acme-agent" });
const machine = (userId: Id<"usr">): Principal => ({ kind: "machine", userId, machineId: `mch_${uuid(8)}` as Id<"mch"> });

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });

// 操作ごとに形の違う要素の結果。中身は expect で照らす
type Item = { state: string; install_url: string; authorize_url: string; project_id: Id<"prj">; installations: [{ repositories: unknown[] }] };
type Reply = { ok: boolean; item: Item; items: Record<string, unknown>[] };

type FakeInstallation = { account: string; suspended?: boolean; selection?: "all" | "selected"; repositories: [number, string][] };

// 偽の GitHub。利用者の token は認可コードから決まり（code-<名前> → user-<名前>）、読めるリポジトリを利用者ごとに持つ
function fakeGithub() {
  const installations = new Map<number, FakeInstallation>([
    [1001, { account: "acme", repositories: Array.from({ length: 130 }, (_, k): [number, string] => [2001 + k, `acme/${k === 0 ? "Web" : `repo-${k}`}`]) }],
    [1002, { account: "other", repositories: [[9001, "other/secret"]] }],
  ]);
  const users: Record<string, Record<number, number[]>> = { owner: { 1001: installations.get(1001)!.repositories.map(([id]) => id) }, second: { 1001: [2002] }, nobody: {} };
  const requests: string[] = [];
  const fetch = async (input: Request): Promise<Response> => {
    const url = new URL(input.url);
    requests.push(`${input.method} ${url.pathname}`);
    const token = (input.headers.get("authorization") ?? "").replace("Bearer ", "");
    const page = <T>(key: string, all: T[]) => {
      const [n, per] = [Number(url.searchParams.get("page")), Number(url.searchParams.get("per_page"))];
      return Response.json({ total_count: all.length, [key]: all.slice((n - 1) * per, n * per) });
    };
    const repos = (list: [number, string][]) => list.map(([id, full_name]) => ({ id, full_name, visibility: full_name === "acme/Web" ? "private" : "internal" }));
    if (url.pathname === "/login/oauth/access_token") {
      const code = new URLSearchParams(await input.text()).get("code") ?? "";
      return Response.json(code.startsWith("code-") ? { access_token: code.replace("code-", "user-") } : { error: "bad_verification_code" });
    }
    const mine = users[token.replace("user-", "")] ?? {};
    if (url.pathname === "/user/installations") return page("installations", Object.keys(mine).map((id) => ({ id: Number(id), account: { login: installations.get(Number(id))!.account }, suspended_at: null, repository_selection: installations.get(Number(id))!.selection })));
    const ofUser = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
    if (ofUser) return page("repositories", repos(installations.get(Number(ofUser[1]))!.repositories.filter(([id]) => mine[Number(ofUser[1])]?.includes(id))));
    if (url.pathname === "/installation/repositories") return page("repositories", repos(installations.get(Number(token.replace("inst-", "")))!.repositories));
    // ここから先は App の JWT で呼ぶ
    const [head, payload, signature] = token.split(".");
    if (!verify("RSA-SHA256", Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(signature ?? "", "base64url"))) return new Response(null, { status: 401 });
    const ofApp = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(url.pathname);
    const found = installations.get(Number(ofApp?.[1]));
    if (!ofApp || !found) return new Response(null, { status: 404 });
    if (ofApp[2]) return Response.json({ token: `inst-${ofApp[1]}` }, { status: 201 });
    return Response.json({ id: Number(ofApp[1]), account: { login: found.account }, suspended_at: found.suspended ? AT : null });
  };
  return { installations, users, requests, fetch };
}

function world(options: { github?: boolean } = {}) {
  const table = fakeTable();
  const now = { ms: T0 };
  const clock = createClock(() => now.ms);
  const lines: string[] = [];
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line));
  const gh = fakeGithub();
  const github = createGithubApp(
    { appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" },
    async (id) => (id === "key" ? privateKey : "acme-secret"),
    { clock, log, fetch: gh.fetch },
  );
  const scope = createApiScope(table.db);
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createProjectHandlers({ clock, github: options.github === false ? null : github, webOrigin: "https://app.example.com", isPrivateRepository: createPrivateRepositoryCheck(options.github === false ? null : github, log), visibleProjects: (p) => visibleProjectIds(p, scope), log }),
    scope,
    auth: {} as AuthSetup,
    db: table.db,
    clock,
    log,
  };
  const seat = (teamId: Id<"team">, userId: Id<"usr">, role: "owner" | "member") => {
    table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: teamId, user_id: userId, role, added_at: AT }));
    table.setIndex("teams", "user-seats", table.rows("teams").map(({ sk, user_id, team_id, role }) => ({ sk, user_id, team_id, role })));
  };
  for (const userId of [OWNER, MEMBER, OUTSIDER, SECOND_OWNER]) table.seed("users", writeRow(cognitoSubjectCodec, { schema_version: 1, version: 1, incarnation: INC, cognito_sub: `sub-${userId}`, cognito_username: `google_${userId}`, idp: "google", subject: userId, user_id: userId, bound_auth_time: AT }));
  seat(TEAM, OWNER, "owner");
  seat(TEAM, MEMBER, "member");
  seat(TEAM, SECOND_OWNER, "owner");
  seat(OTHER_TEAM, OUTSIDER, "owner");

  const call = async (principal: Principal, operation: string, items: unknown[]) => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items, requestId: "req-1", remainingMs: () => 10_000 }, deps);
    table.setIndex("projects", "team-projects", table.rows("projects").filter((r) => r["sk"] === "PROJECT").map(({ current_team_id, project_id, name }) => ({ current_team_id, project_id, name })));
    return result;
  };
  const one = async (principal: Principal, operation: string, item: object): Promise<Reply> => {
    const result = await call(principal, operation, [item]);
    return (result.kind === "items" ? result.items[0] : result) as Reply;
  };
  let keys = 0x1000;
  const key = () => uuid((keys += 1));

  const link = async (principal: Principal, who: string, repositoryIds: number[]) => {
    const started = await one(principal, "github_installations.start", { team_id: TEAM, idempotency_key: key() });
    const state = started.item.state;
    expect(await one(principal, "github_installations.verify", { team_id: TEAM, state, code: `code-${who}`, installation_id: 1001, idempotency_key: key() })).toMatchObject({ ok: true });
    return one(principal, "github_installations.link", { team_id: TEAM, state, installation_id: 1001, repository_ids: repositoryIds, idempotency_key: key() });
  };
  const create = (item: object, principal = human(OWNER)) => one(principal, "projects.create", { team_id: TEAM, name: "acme-web", idempotency_key: key(), ...item });
  const created = async (subs: string[] = []): Promise<Id<"prj">> => {
    expect(await link(human(OWNER), "owner", [2001, 2002, 2003, 2004, 2130])).toMatchObject({ ok: true });
    return (await create({ primary_repository: "acme/Web", sub_repositories: subs })).item.project_id;
  };
  return { table, now, lines, gh, call, one, key, link, create, created, seat };
}

const failure = (status: number, reason: string) => ({ ok: false, status, reason });

describe("GitHub App の導入を結ぶ（#259）", () => {
  it("読めるリポジトリが 1000 を超えれば、今の値・上限・減らし方を付けて断る", async () => {
    const w = world();
    const many = Array.from({ length: 1001 }, (_, k): [number, string] => [3001 + k, `acme/many-${k}`]);
    w.gh.installations.get(1001)!.repositories = many;
    w.gh.users["owner"] = { 1001: many.map(([id]) => id) };
    const { item } = await w.one(human(OWNER), "github_installations.start", { team_id: TEAM, idempotency_key: w.key() });
    expect(await w.one(human(OWNER), "github_installations.verify", { team_id: TEAM, state: item.state, code: "code-owner", idempotency_key: w.key() })).toEqual({
      ...failure(409, "github_repositories_too_many"),
      capacity: { now: 1001, limit: 1000, unit: "items", reduce: "remove" },
    });
  });

  it("始める・戻りを確かめる・結ぶの順で結び、本人の選んだリポジトリの今の名前を一覧で返す", async () => {
    const w = world();
    const started = await w.one(human(OWNER), "github_installations.start", { team_id: TEAM, idempotency_key: w.key() });
    const { state, install_url: install, authorize_url: authorize } = started.item;
    expect(install).toBe(`https://github.com/apps/acme-app/installations/new?state=${state}`);
    expect(Object.fromEntries(new URL(authorize).searchParams)).toEqual({ client_id: "acme-client", redirect_uri: "https://app.example.com/github/return", state });

    const verified = await w.one(human(OWNER), "github_installations.verify", { team_id: TEAM, state, code: "code-owner", idempotency_key: w.key() });
    expect(verified.item.installations).toHaveLength(1);
    expect(verified.item.installations[0]).toMatchObject({ installation_id: 1001, account: "acme" });
    // 2 ページ目まで読む
    expect(verified.item.installations[0].repositories).toHaveLength(130);

    expect(await w.one(human(OWNER), "github_installations.link", { team_id: TEAM, state, installation_id: 1001, repository_ids: [2001, 2002], idempotency_key: w.key() })).toEqual({ ok: true, item: { team_id: TEAM, installation_id: 1001 } });
    w.gh.installations.get(1001)!.repositories[1] = [2002, "acme/renamed"];
    expect(await w.one(human(OWNER), "github_installations.list", { team_id: TEAM })).toEqual({
      ok: true,
      items: [{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/Web", "acme/renamed"], private_repositories: ["acme/Web"], readers: null }],
      next_cursor: null,
    });
    // 取引は 1 回だけ使える
    expect(await w.one(human(OWNER), "github_installations.link", { team_id: TEAM, state, installation_id: 1001, repository_ids: [2001], idempotency_key: w.key() })).toEqual(failure(409, "github_flow_invalid"));
    // 認可コード・token・リポジトリの名前を、ログと表に残さない
    expect(w.lines.join("\n")).not.toMatch(/code-owner|user-owner|inst-1001|acme\/Web/);
    expect(JSON.stringify(w.table.rows("projects"))).not.toMatch(/code-owner|user-owner|acme\/Web/);
  });

  it("ほかの人・ほかのセッション・ほかのチーム・期限切れ・無い取引は、どれも同じ github_flow_invalid で断る", async () => {
    const w = world();
    const { state } = (await w.one(human(OWNER), "github_installations.start", { team_id: TEAM, idempotency_key: w.key() })).item;
    const attempts: [Principal, object][] = [
      [human(SECOND_OWNER), { team_id: TEAM, state }],
      [human(OWNER, "session-2"), { team_id: TEAM, state }],
      [human(OUTSIDER), { team_id: OTHER_TEAM, state }],
      [human(OWNER), { team_id: TEAM, state: uuid(0xffff) }],
    ];
    const refusals = async () => {
      for (const [principal, flow] of attempts) {
        expect(await w.one(principal, "github_installations.verify", { ...flow, code: "code-owner", idempotency_key: w.key() })).toEqual(failure(409, "github_flow_invalid"));
        expect(await w.one(principal, "github_installations.link", { ...flow, installation_id: 1001, repository_ids: [2001], idempotency_key: w.key() })).toEqual(failure(409, "github_flow_invalid"));
      }
    };
    await refusals();
    // 断るときは認可コードを使わない
    expect(w.gh.requests).toEqual([]);
    expect(await w.one(human(OWNER), "github_installations.verify", { team_id: TEAM, state, code: "code-owner", idempotency_key: w.key() })).toMatchObject({ ok: true });
    await refusals();
    w.now.ms += GITHUB_FLOW_TTL_MS;
    expect(await w.one(human(OWNER), "github_installations.link", { team_id: TEAM, state, installation_id: 1001, repository_ids: [2001], idempotency_key: w.key() })).toEqual(failure(409, "github_flow_invalid"));
  });

  it("ミッションの証明でも結べる。流れは始めたミッションのセッションのもので、ほかのミッションのセッションと本人のログインからは続けられない", async () => {
    const w = world();
    const mission = (n: number): Principal => ({ kind: "mission", userId: OWNER, sessionId: `ses_${uuid(n)}` });
    const { state } = (await w.one(mission(1), "github_installations.start", { team_id: TEAM, idempotency_key: w.key() })).item;
    for (const other of [mission(2), human(OWNER)]) {
      expect(await w.one(other, "github_installations.verify", { team_id: TEAM, state, code: "code-owner", idempotency_key: w.key() })).toEqual(failure(409, "github_flow_invalid"));
    }
    expect(await w.link(mission(1), "owner", [2001])).toMatchObject({ ok: true });
    expect(await w.one(human(OWNER), "github_installations.list", { team_id: TEAM })).toMatchObject({ items: [{ repositories: ["acme/Web"] }] });
  });

  it("戻りの URL の installation_id を書き換えても、本人から見えない導入と読めないリポジトリを結べない", async () => {
    const w = world();
    const { state } = (await w.one(human(SECOND_OWNER), "github_installations.start", { team_id: TEAM, idempotency_key: w.key() })).item;
    const flow = { team_id: TEAM, state };
    expect(await w.one(human(SECOND_OWNER), "github_installations.verify", { ...flow, code: "code-second", installation_id: 1002, idempotency_key: w.key() })).toEqual(failure(409, "github_installation_not_visible"));
    expect(await w.one(human(SECOND_OWNER), "github_installations.verify", { ...flow, code: "bad", idempotency_key: w.key() })).toEqual(failure(409, "github_code_rejected"));
    expect(await w.one(human(SECOND_OWNER), "github_installations.verify", { ...flow, code: "code-second", idempotency_key: w.key() })).toMatchObject({ ok: true });
    for (const choice of [{ installation_id: 1002, repository_ids: [9001] }, { installation_id: 1001, repository_ids: [2002, 2001] }]) {
      expect(await w.one(human(SECOND_OWNER), "github_installations.link", { ...flow, ...choice, idempotency_key: w.key() })).toEqual(failure(409, "github_repository_not_readable"));
    }
    expect(await w.one(human(SECOND_OWNER), "github_installations.list", { team_id: TEAM })).toMatchObject({ items: [] });
  });

  it("持ち主でない人は 403、席の無い人は 404、委任は 403、App を設定していない設置は 409", async () => {
    const w = world();
    const item = () => ({ team_id: TEAM, idempotency_key: w.key() });
    expect(await w.one(human(MEMBER), "github_installations.start", item())).toEqual(failure(403, "role_insufficient"));
    expect(await w.one(human(OUTSIDER), "github_installations.start", item())).toEqual(failure(404, "not_found"));
    expect(await w.one(delegation(OWNER, [NO_PROJECT]), "github_installations.start", item())).toMatchObject({ status: 403, reason: "human_only" });
    const bare = world({ github: false });
    expect(await bare.one(human(OWNER), "github_installations.start", item())).toEqual(failure(409, "github_app_unconfigured"));
    expect(await bare.one(human(OWNER), "github_installations.list", { team_id: TEAM })).toEqual({ ok: true, items: [], next_cursor: null });
  });

  it("止められた導入は suspended で返し、GitHub で消えた導入は一覧から除く", async () => {
    const w = world();
    await w.link(human(OWNER), "owner", [2001]);
    w.gh.installations.get(1001)!.suspended = true;
    expect(await w.one(human(OWNER), "github_installations.list", { team_id: TEAM })).toMatchObject({ items: [{ state: "suspended", repositories: [] }] });
    w.gh.installations.delete(1001);
    expect(await w.one(human(OWNER), "github_installations.list", { team_id: TEAM })).toMatchObject({ items: [] });
  });
});

describe("GitHub App の導入を結び直す（#969）", () => {
  type Shown = { installation_id: number; linked: boolean; selection: string; repositories: { repository_id: number; name: string; linked: boolean; elsewhere: boolean; uses: unknown[] }[] };
  const verifyIn = async (w: ReturnType<typeof world>, teamId: Id<"team">) => {
    const { state } = (await w.one(human(OWNER), "github_installations.start", { team_id: teamId, idempotency_key: w.key() })).item;
    const verified = await w.one(human(OWNER), "github_installations.verify", { team_id: teamId, state, code: "code-owner", installation_id: 1001, idempotency_key: w.key() });
    return { state, installation: (verified.item.installations as unknown as Shown[])[0]! };
  };
  const byId = (shown: Shown, id: number) => shown.repositories.find((r) => r.repository_id === id)!;

  it("初めて結ぶ導入は linked が偽で、どのリポジトリも結んでいない", async () => {
    const w = world();
    const { installation } = await verifyIn(w, TEAM);
    expect(installation.linked).toBe(false);
    expect(installation.repositories.filter((r) => r.linked)).toEqual([]);
  });

  it("結んだ 2 件を ID で示し、使っているプロジェクトを添える。1 件足して結ぶと 3 件になる", async () => {
    const w = world();
    expect(await w.link(human(OWNER), "owner", [2001, 2002])).toMatchObject({ ok: true });
    expect(await w.create({ primary_repository: "acme/Web", sub_repositories: [] })).toMatchObject({ ok: true });
    // 結んだ後に GitHub で名前が変わっても、ID で照らすので外れない
    w.gh.installations.get(1001)!.repositories[1] = [2002, "acme/renamed"];
    const { state, installation } = await verifyIn(w, TEAM);
    expect(installation.linked).toBe(true);
    expect(installation.repositories.filter((r) => r.linked).map((r) => r.repository_id)).toEqual([2001, 2002]);
    expect(byId(installation, 2001).uses).toEqual([{ project: "acme-web", as: "repository" }]);
    expect(byId(installation, 2002)).toMatchObject({ name: "acme/renamed", linked: true, uses: [] });
    expect(byId(installation, 2003)).toMatchObject({ linked: false, uses: [] });

    expect(await w.one(human(OWNER), "github_installations.link", { team_id: TEAM, state, installation_id: 1001, repository_ids: [2001, 2002, 2003], idempotency_key: w.key() })).toMatchObject({ ok: true });
    expect(await w.one(human(OWNER), "github_installations.list", { team_id: TEAM })).toMatchObject({ items: [{ repositories: ["acme/Web", "acme/renamed", "acme/repo-2"] }] });
  });

  it("ほかのチームの結びとプロジェクトは、結び直しの候補に出さない", async () => {
    const w = world();
    w.seat(OTHER_TEAM, OWNER, "owner");
    const { state } = (await w.one(human(OWNER), "github_installations.start", { team_id: OTHER_TEAM, idempotency_key: w.key() })).item;
    await w.one(human(OWNER), "github_installations.verify", { team_id: OTHER_TEAM, state, code: "code-owner", installation_id: 1001, idempotency_key: w.key() });
    expect(await w.one(human(OWNER), "github_installations.link", { team_id: OTHER_TEAM, state, installation_id: 1001, repository_ids: [2001, 2002, 2003], idempotency_key: w.key() })).toMatchObject({ ok: true });
    expect(await w.one(human(OWNER), "projects.create", { team_id: OTHER_TEAM, name: "acme-other", primary_repository: "acme/Web", idempotency_key: w.key() })).toMatchObject({ ok: true });

    const { installation } = await verifyIn(w, TEAM);
    expect(installation.linked).toBe(false);
    expect(installation.repositories.filter((r) => r.linked || r.uses.length > 0)).toEqual([]);
    expect(w.lines.join("\n")).not.toContain("acme-other");
  });

  it("GitHub で許した範囲を返す。選んだリポジトリだけなら selected、すべてか分からなければ all（#1545）", async () => {
    const w = world();
    expect((await verifyIn(w, TEAM)).installation.selection).toBe("all");
    w.gh.installations.get(1001)!.selection = "selected";
    expect((await verifyIn(w, TEAM)).installation.selection).toBe("selected");
    w.gh.installations.get(1001)!.selection = "all";
    expect((await verifyIn(w, TEAM)).installation.selection).toBe("all");
  });

  it("自分の席のあるほかのチームへ結んだリポジトリにだけ elsewhere を立てる。席の無いチームの結びは示さない（#1545）", async () => {
    const w = world();
    expect((await verifyIn(w, TEAM)).installation.repositories.filter((r) => r.elsewhere)).toEqual([]);
    w.seat(OTHER_TEAM, OWNER, "owner");
    const { state } = (await w.one(human(OWNER), "github_installations.start", { team_id: OTHER_TEAM, idempotency_key: w.key() })).item;
    await w.one(human(OWNER), "github_installations.verify", { team_id: OTHER_TEAM, state, code: "code-owner", installation_id: 1001, idempotency_key: w.key() });
    expect(await w.one(human(OWNER), "github_installations.link", { team_id: OTHER_TEAM, state, installation_id: 1001, repository_ids: [2002], idempotency_key: w.key() })).toMatchObject({ ok: true });
    // 結んだチームの中では、ほかのチームの結びではない
    const inOther = await w.one(human(OWNER), "github_installations.start", { team_id: OTHER_TEAM, idempotency_key: w.key() });
    const again = await w.one(human(OWNER), "github_installations.verify", { team_id: OTHER_TEAM, state: inOther.item.state, code: "code-owner", installation_id: 1001, idempotency_key: w.key() });
    expect((again.item.installations as unknown as Shown[])[0]!.repositories.filter((r) => r.elsewhere)).toEqual([]);

    const { installation } = await verifyIn(w, TEAM);
    expect(installation.repositories.filter((r) => r.elsewhere).map((r) => r.repository_id)).toEqual([2002]);
    // 席を外れたチームの結びは、もう示さない
    w.table.remove("teams", { pk: `TEAM#${OTHER_TEAM}`, sk: `SEAT#${OWNER}` });
    expect((await verifyIn(w, TEAM)).installation.repositories.filter((r) => r.elsewhere)).toEqual([]);
  });
});

describe("プロジェクトとリポジトリ（I1・I3）", () => {
  it("プロジェクト・主とサブのリポジトリ・割り当てを 1 つのトランザクションで書き、読み返せる", async () => {
    const w = world();
    const projectId = await w.created(["acme/repo-1"]);
    const rows = w.table.transactions.at(-2)!.concat(w.table.transactions.at(-1)!).filter((i) => i.table === "projects" && i.op === "put").map((i) => i.key.sk?.split("#")[0]);
    expect(rows.sort()).toEqual(["ASSIGN", "PRIMARY", "PROJECT", "REPO", "REPO"]);
    expect(await w.one(human(MEMBER), "projects.get", { project_id: projectId })).toEqual({ ok: true, item: { project_id: projectId, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } });
    const repositories = (await w.one(human(MEMBER), "repositories.list", { project_id: projectId })).items;
    expect(repositories.map((r) => [r.github_repo, r.primary]).sort()).toEqual([["acme/Web", true], ["acme/repo-1", false]]);
    expect(await w.one(human(OWNER), "projects.list", {})).toEqual({ ok: true, items: [{ project_id: projectId, team_id: TEAM, name: "acme-web", shared_document_repository: null }], next_cursor: null });
  });

  it("新しいプロジェクトの行に、廃した進行テーブルの DB の列を書かない（#3081）", async () => {
    const w = world();
    const projectId = await w.created();
    const row = w.table.row("projects", { pk: `PROJECT#${projectId}`, sk: "PROJECT" })!;
    expect(row).toMatchObject({ project_id: projectId, name: "acme-web" });
    expect(Object.keys(row).filter((column) => column.startsWith("progress_db_"))).toEqual([]);
  });

  it("リポジトリが非公開かは、確かめられたときだけ真で返す。見えない人と、登録していないリポジトリには 404 を返す", async () => {
    const w = world();
    const projectId = await w.created(["acme/repo-1"]);
    const get = (who: Principal, repository: string) => w.one(who, "repositories.get", { project_id: projectId, repository });
    expect(await get(human(MEMBER), "acme/web")).toEqual({ ok: true, item: { project_id: projectId, repository: "acme/web", private: true } });
    expect(await get(human(MEMBER), "acme/repo-1")).toMatchObject({ item: { private: false } });
    expect(await get(human(OUTSIDER), "acme/web")).toEqual(failure(404, "not_found"));
    expect(await get(human(MEMBER), "acme/repo-2")).toEqual(failure(404, "not_found"));
  });

  it("I1: 主の無い登録と、2 つ目の主の登録を 409 で拒み、何も書かない", async () => {
    const w = world();
    const projectId = await w.created();
    const before = w.table.rows("projects");
    expect(await w.create({})).toEqual(failure(409, "primary_repository_missing"));
    expect(await w.create({ sub_repositories: ["acme/repo-1"] })).toEqual(failure(409, "primary_repository_missing"));
    expect(await w.one(human(OWNER), "repositories.add", { project_id: projectId, github_repo: "acme/repo-1", primary: true, idempotency_key: w.key() })).toEqual(failure(409, "primary_repository_exists"));
    expect(w.table.rows("projects")).toEqual(before);
  });

  it("#144: 主のリポジトリを外す要求を、人でも委任でも 409 primary_repository で拒む。サブは外せる", async () => {
    const w = world();
    const projectId = await w.created(["acme/repo-1"]);
    const items = (await w.one(human(OWNER), "repositories.list", { project_id: projectId })).items as { repo_id: string; primary: boolean }[];
    const [primary, sub] = [items.find((r) => r.primary)!.repo_id, items.find((r) => !r.primary)!.repo_id];
    for (const principal of [human(OWNER), delegation(OWNER, [projectId])]) {
      expect(await w.one(principal, "repositories.remove", { project_id: projectId, repo_id: primary })).toEqual(failure(409, "primary_repository"));
    }
    // 見えるか・役割が足りるかは、主かどうかより先
    expect(await w.one(human(OUTSIDER), "repositories.remove", { project_id: projectId, repo_id: primary })).toEqual(failure(404, "not_found"));
    expect(await w.one(human(MEMBER), "repositories.remove", { project_id: projectId, repo_id: primary })).toEqual(failure(403, "role_insufficient"));
    expect(await w.one(delegation(OWNER, [projectId]), "repositories.remove", { project_id: projectId, repo_id: sub })).toEqual({ ok: true, item: { repo_id: sub } });
    expect((await w.one(human(OWNER), "repositories.list", { project_id: projectId })).items).toHaveLength(1);
  });

  it("#144: 読んだ後に主へ変わった行は、確定のときの条件で消えない", async () => {
    const w = world();
    const projectId = await w.created(["acme/repo-1"]);
    const sub = w.table.rows("projects").find((r) => r["primary"] === false)!;
    const { db } = w.table;
    const write = db.transactWrite.bind(db);
    db.transactWrite = async (items) => {
      // 版を変えない書き換えでも、主であることの条件だけで止まる
      if (items.some((i) => i.op === "delete")) w.table.seed("projects", { ...sub, primary: true });
      return write(items);
    };
    expect(await w.one(human(OWNER), "repositories.remove", { project_id: projectId, repo_id: String(sub["repo_id"]) })).toEqual(failure(409, "primary_repository"));
    expect(w.table.row("projects", { pk: String(sub["pk"]), sk: String(sub["sk"]) })).toBeDefined();
  });

  it("結んだ一覧に無いリポジトリ・別の持ち主が結んだだけのリポジトリ・重なりを拒む", async () => {
    const w = world();
    const projectId = await w.created();
    expect(await w.create({ primary_repository: "other/secret" })).toEqual(failure(409, "repository_not_allowed"));
    expect(await w.create({ primary_repository: "acme/Web" }, human(SECOND_OWNER))).toEqual(failure(409, "repository_not_allowed"));
    expect(await w.create({ primary_repository: "acme/Web", sub_repositories: ["ACME/web"] })).toEqual(failure(409, "repository_already_added"));
    expect(await w.one(human(OWNER), "repositories.add", { project_id: projectId, github_repo: "acme/web", idempotency_key: w.key() })).toEqual(failure(409, "repository_already_added"));
  });

  it("repositories.add: 1 つの要求で複数を足せ、重なりがあればどれも書かない。委任でも足せる", async () => {
    const w = world();
    const projectId = await w.created();
    const add = (principal: Principal, names: string[]) => w.call(principal, "repositories.add", names.map((github_repo) => ({ project_id: projectId, github_repo, idempotency_key: w.key() })));
    expect(await add(human(OWNER), ["acme/repo-1", "ACME/repo-1"])).toMatchObject({ items: [failure(409, "not_applied"), failure(409, "repository_already_added")] });
    expect(await add(delegation(OWNER, [projectId]), ["acme/repo-1", "acme/repo-2"])).toMatchObject({ items: [{ ok: true }, { ok: true }] });
    expect((await w.one(human(OWNER), "repositories.list", { project_id: projectId })).items).toHaveLength(3);
  });

  it("repositories.add: 文書の場所を添えると 1 回で入り、添えなければ既定になる。正しくない場所は断る（#2318）", async () => {
    const w = world();
    const projectId = await w.created();
    const add = (extra: object) => w.one(human(OWNER), "repositories.add", { project_id: projectId, idempotency_key: w.key(), ...extra });
    expect(await add({ github_repo: "acme/repo-1", doc_branch: "main", doc_paths: ["design", "docs/guide"] })).toMatchObject({ ok: true });
    expect(await add({ github_repo: "acme/repo-2", doc_branch: null })).toMatchObject({ ok: true });
    const rows = (await w.one(human(OWNER), "repositories.list", { project_id: projectId })).items;
    expect(rows.find((r) => r["github_repo"] === "acme/repo-1")).toMatchObject({ doc_branch: "main", doc_paths: ["design", "docs/guide"] });
    expect(rows.find((r) => r["github_repo"] === "acme/repo-2")).toMatchObject({ doc_branch: null, doc_paths: ["docs"] });
    const item = OPERATIONS.find((o) => o.name === "repositories.add")!.item;
    for (const doc_paths of [[], ["../secret"], ["/etc"]]) expect(item.safeParse({ project_id: projectId, github_repo: "acme/repo-3", idempotency_key: w.key(), doc_paths }).success).toBe(false);
  });

  it("足したリポジトリごとに、.ndf/ の用意を利用者の下に残す。断った要求では残さない", async () => {
    const w = world();
    const prepares = () => w.table.rows("local").map(({ pk, repository, project_id, prepare, state, machine_id }) => ({ pk, repository, project_id, prepare, state, machine_id }));
    const projectId = await w.created(["acme/repo-1"]);
    const row = (repository: string) => ({ pk: `USER#${OWNER}`, repository, project_id: projectId, prepare: true, state: "pending", machine_id: null });
    expect(prepares()).toEqual(expect.arrayContaining([row("acme/Web"), row("acme/repo-1")]));
    expect(prepares()).toHaveLength(2);
    const add = (github_repo: string) => w.one(human(OWNER), "repositories.add", { project_id: projectId, github_repo, idempotency_key: w.key() });
    expect(await add("acme/repo-2")).toMatchObject({ ok: true });
    expect(prepares()).toContainEqual(row("acme/repo-2"));
    expect(await add("acme/repo-2")).toMatchObject({ ok: false });
    expect(prepares()).toHaveLength(3);
  });

  it("操作の上限いっぱいの要素でも 1 つのトランザクションに収まる", async () => {
    const w = world();
    await w.link(human(OWNER), "owner", Array.from({ length: 130 }, (_, k) => 2001 + k));
    const subs = Array.from({ length: 10 }, (_, k) => `acme/repo-${k + 1}`);
    const create = OPERATIONS.find((o) => o.name === "projects.create")!.allOrNothing!.maxItems;
    const made = await w.call(human(OWNER), "projects.create", Array.from({ length: create }, (_, k) => ({ team_id: TEAM, name: `acme-${k}`, primary_repository: `acme/repo-${k + 50}`, sub_repositories: subs, idempotency_key: w.key() })));
    expect(made).toMatchObject({ kind: "items", items: Array.from({ length: create }, () => ({ ok: true })) });
    const projectId = (made as unknown as { items: Reply[] }).items[0]!.item.project_id;
    const adds = OPERATIONS.find((o) => o.name === "repositories.add")!.allOrNothing!.maxItems;
    const added = await w.call(human(OWNER), "repositories.add", Array.from({ length: adds }, (_, k) => ({ project_id: projectId, github_repo: `acme/repo-${k + 20}`, idempotency_key: w.key() })));
    expect(added).toMatchObject({ kind: "items", items: Array.from({ length: adds }, () => ({ ok: true })) });
  });

  describe("メインの重なり（#775）", () => {
    const TAKEN = failure(409, "primary_repository_taken");

    it("ほかのプロジェクトのサブをメインに、メインをサブにしたプロジェクトを作れ、メインをサブとして足せる", async () => {
      const w = world();
      const first = await w.created(["acme/repo-1"]);
      const second = await w.create({ name: "acme-second", primary_repository: "acme/repo-1", sub_repositories: ["acme/Web"] });
      expect(second).toMatchObject({ ok: true });
      const third = await w.create({ name: "acme-third", primary_repository: "acme/repo-2" });
      expect(await w.one(human(OWNER), "repositories.add", { project_id: third.item.project_id, github_repo: "acme/Web", idempotency_key: w.key() })).toMatchObject({ ok: true });
      const of = async (project_id: string) => (await w.one(human(OWNER), "repositories.list", { project_id })).items.map((r) => [r["github_repo"], r["primary"]]).sort();
      expect(await of(first)).toEqual([["acme/Web", true], ["acme/repo-1", false]]);
      expect(await of(second.item.project_id)).toEqual([["acme/Web", false], ["acme/repo-1", true]]);
    });

    it("同じチームの別のプロジェクトのメインは、索引が追いつく前でも、大文字と小文字が違っても断り、何も書かない", async () => {
      const w = world();
      await w.created();
      const before = w.table.rows("projects");
      expect(await w.create({ primary_repository: "ACME/web" })).toEqual(TAKEN);
      w.table.setIndex("projects", "team-projects", []);
      expect(await w.create({ primary_repository: "acme/Web" })).toEqual(TAKEN);
      expect(w.table.rows("projects")).toEqual(before);
    });

    it("控えの行ができる前に作ったプロジェクトのメインも断る", async () => {
      const w = world();
      await w.created();
      const claim = w.table.rows("projects").find((r) => String(r["sk"]).startsWith("PRIMARY#"))!;
      await w.table.db.transactWrite([{ table: "projects", op: "delete", key: { pk: String(claim["pk"]), sk: String(claim["sk"]) }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
      expect(await w.create({ primary_repository: "acme/Web" })).toEqual(TAKEN);
    });

    it("同時に 2 つ作っても 1 つだけ通る。1 つの要求に並べても通らない", async () => {
      const w = world();
      await w.link(human(OWNER), "owner", [2001, 2002]);
      const { db } = w.table;
      const write = db.transactWrite.bind(db);
      const replies: Reply[] = [];
      // 片方が読み終えて書く直前に、もう片方を確定させる
      db.transactWrite = async (items) => {
        if (items.some((i) => i.key.sk === "PROJECT")) {
          db.transactWrite = write;
          replies.push(await w.create({ name: "acme-second", primary_repository: "acme/Web" }));
        }
        return write(items);
      };
      replies.push(await w.create({ primary_repository: "acme/Web" }));
      expect(replies).toEqual([expect.objectContaining({ ok: true }), TAKEN]);
      expect(w.table.rows("projects").filter((r) => r["sk"] === "PROJECT")).toHaveLength(1);

      const both = await w.call(human(OWNER), "projects.create", ["a", "b"].map((name) => ({ team_id: TEAM, name, primary_repository: "acme/repo-1", idempotency_key: w.key() })));
      expect(both).toMatchObject({ items: [failure(409, "not_applied"), TAKEN] });
    });

    it("アーカイブしたプロジェクトのメインは、またメインにできる", async () => {
      const w = world();
      const projectId = await w.created();
      expect(await w.one(human(OWNER), "projects.archive", { project_id: projectId, version: 1 })).toMatchObject({ ok: true });
      expect(await w.create({ primary_repository: "acme/Web" })).toMatchObject({ ok: true });
      expect(await w.create({ primary_repository: "acme/Web" })).toEqual(TAKEN);
    });
  });

  it("projects.update: 読んだ版を条件に名前を変え、古い版は 409", async () => {
    const w = world();
    const projectId = await w.created();
    expect(await w.one(delegation(OWNER, [projectId]), "projects.update", { project_id: projectId, name: "renamed", version: 1 })).toEqual({ ok: true, item: { project_id: projectId, version: 2 } });
    expect(await w.one(human(OWNER), "projects.update", { project_id: projectId, name: "again", version: 1 })).toEqual(failure(409, "version_mismatch"));
    expect(await w.one(human(OWNER), "projects.get", { project_id: projectId })).toMatchObject({ item: { name: "renamed" } });
  });

  it("I3: 割り当ての操作は、委任と手元のマシンの token では 403 になる", async () => {
    const w = world();
    const projectId = await w.created();
    const item = { team_id: TEAM, name: "acme", primary_repository: "acme/Web", idempotency_key: w.key() };
    const count = w.table.rows("projects").length;
    expect(await w.one(delegation(OWNER, [projectId]), "projects.create", item)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await w.one(machine(OWNER), "projects.create", item)).toMatchObject({ status: 403, reason: "scope_insufficient" });
    expect(w.table.rows("projects")).toHaveLength(count);
  });

  it("I3: 同じプロジェクトへ 2 つ目の今の割り当てを書けない", async () => {
    const w = world();
    const projectId = await w.created();
    const before = w.table.rows("projects").filter((r) => r["current_team_id"] !== undefined);
    expect(before).toHaveLength(1);
    // 今の割り当てはプロジェクトの行の 1 つの列だけが持つ。別のチームを今の割り当てにした行を足そうとしても、同じ行なので通らない
    const second = putIfAbsent({ table: "projects", item: { ...before[0], current_team_id: OTHER_TEAM, current_assign_id: "second" } as unknown as Row, onConflict: "state_mismatch" });
    expect((await writeAtomically(w.table.db, [second])).ok).toBe(false);
    expect(await w.one(human(OUTSIDER), "projects.list", {})).toMatchObject({ items: [] });
    expect(await w.one(human(OWNER), "projects.get", { project_id: projectId })).toMatchObject({ item: { team_id: TEAM } });
  });
});

describe("課題の読み取り（GraphQL）", () => {
  const raw = (number: number, state = "OPEN") => ({ number, title: `課題 ${number}`, url: `https://github.com/acme/web/issues/${number}`, updatedAt: AT, state, author: null, milestone: { title: "v1" } });
  const app = (answer: (body: { query: string; variables: Record<string, unknown> }) => Response) => {
    const gh = fakeGithub();
    const asked: Record<string, unknown>[] = [];
    const github = createGithubApp({ appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" }, async () => privateKey, {
      clock: createClock(() => T0),
      log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
      fetch: async (input: Request) => {
        if (new URL(input.url).pathname !== "/graphql") return gh.fetch(input);
        const body = (await input.json()) as { query: string; variables: Record<string, unknown> };
        asked.push(body.variables);
        return answer(body);
      },
    });
    return { github, asked, gh };
  };

  it("開いている課題を、次のカーソルとともに返す。導入の token は使い回す", async () => {
    const a = app(() => Response.json({ data: { repository: { issues: { nodes: [raw(1)], pageInfo: { hasNextPage: true, endCursor: "next" } } } } }));
    const issues = [{ number: 1, title: "課題 1", url: "https://github.com/acme/web/issues/1", author: null, milestone: "v1", updated_at: AT }];
    expect(await a.github.openIssues(1001, "acme/Web", null)).toEqual({ issues, next: "next" });
    await a.github.openIssues(1001, "acme/Web", "next");
    expect(a.asked).toEqual([{ owner: "acme", name: "Web", after: null }, { owner: "acme", name: "Web", after: "next" }]);
    expect(a.gh.requests.filter((r) => r.endsWith("/access_tokens"))).toHaveLength(1);
  });

  it("担当者で絞るときだけ、GitHub へ絞りを渡す。null は担当者のいない課題（#2235）", async () => {
    const a = app(() => Response.json({ data: { repository: { issues: { nodes: [], pageInfo: {} } } } }));
    await a.github.openIssues(1001, "acme/Web", null, "acme-dev");
    await a.github.openIssues(1001, "acme/Web", null, null);
    await a.github.openIssues(1001, "acme/Web", null);
    expect(a.asked.map((one) => one["filter"])).toEqual([{ assignee: "acme-dev" }, { assignee: null }, undefined]);
  });

  it("Pull Request の変更の量と、先頭のコミットの検査の結果を返す", async () => {
    const head = "0123456789abcdef0123456789abcdef01234567";
    const contexts = { totalCount: 1, checkRunCountsByState: [{ state: "COMPLETED", count: 1 }], statusContextCountsByState: [] };
    const answer = (state: string | null) => () =>
      Response.json({ data: { repository: { pullRequest: { headRefOid: head, changedFiles: 2, additions: 30, deletions: 4, commits: { nodes: [{ commit: { status: null, statusCheckRollup: state === null ? null : { state, contexts } } }] } } } } });
    const read = (state: string | null) => app(answer(state)).github.pullRequest(1001, "acme/Web", 5);
    expect(await read("SUCCESS")).toEqual({ head_sha: head, changed_files: 2, changed_lines: 34, ci: "success" });
    expect((await Promise.all(["FAILURE", "ERROR", "PENDING", "EXPECTED", null].map(read))).map((r) => (r as { ci: string }).ci)).toEqual(["failure", "failure", "pending", "pending", "none"]);
    expect(await app(() => Response.json({ data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest"] }] })).github.pullRequest(1001, "acme/Web", 5)).toBe("unreadable");
  });

  it.each([
    ["承認のチェックだけ", { SUCCESS: 3 }, { ci: "success", waiting_on: "own" }],
    ["ほかのチェック", { SUCCESS: 3, IN_PROGRESS: 1 }, { ci: "pending", waiting_on: "others" }],
  ])("Pull Request の CI が待っているのが%sなら、CI の状態とは別の値で返す", async (_name, runs, expected) => {
    const checkRunCountsByState = Object.entries(runs).map(([state, count]) => ({ state, count }));
    const contexts = { totalCount: checkRunCountsByState.reduce((sum, { count }) => sum + count, 1), checkRunCountsByState, statusContextCountsByState: [{ state: "PENDING", count: 1 }] };
    const commit = { status: { context: { state: "PENDING" } }, statusCheckRollup: { state: "PENDING", contexts } };
    const { github } = app(() => Response.json({ data: { repository: { pullRequest: { headRefOid: "0".repeat(40), changedFiles: 1, additions: 1, deletions: 0, commits: { nodes: [{ commit }] } } } } }));
    expect(await github.pullRequest(1001, "acme/Web", 5)).toMatchObject(expected);
  });

  it("Pull Request のタイトルを 1 回の問い合わせで読み、無い番号は入れない", async () => {
    const queries: string[] = [];
    const answer = ({ query }: { query: string }) => {
      queries.push(query);
      return Response.json({ data: { repository: { p40: { title: "Release: 2.4.0" }, p36: { title: "請求の一覧" }, p99: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "p99"] }] });
    };
    const found = await app(answer).github.pullTitles(1001, "acme/Web", [40, 36, 99, 40]);
    expect(found === "unreadable" ? found : [...found]).toEqual([
      [40, "Release: 2.4.0"],
      [36, "請求の一覧"],
    ]);
    expect(queries).toHaveLength(1);
    expect(await app(() => Response.json({ data: { repository: null }, errors: [{ type: "FORBIDDEN", path: ["repository", "p40"] }] })).github.pullTitles(1001, "acme/Web", [40])).toBe("unreadable");
    // 番号が無ければ GitHub へ聞かない
    expect(await app(() => Response.error()).github.pullTitles(1001, "acme/Web", [])).toEqual(new Map());
  });

  it("権限の不足・見えないリポジトリ・無い導入は unreadable、無い番号と閉じた課題は null", async () => {
    const error = (type: string, path: string[], data: object) => () => Response.json({ data, errors: [{ type, path }] });
    expect(await app(error("FORBIDDEN", ["repository", "issues"], { repository: null })).github.openIssues(1001, "acme/Web", null)).toBe("unreadable");
    expect(await app(error("NOT_FOUND", ["repository"], { repository: null })).github.openIssue(1001, "acme/Web", 1)).toBe("unreadable");
    expect(await app(() => new Response(null, { status: 403 })).github.openIssue(1001, "acme/Web", 1)).toBe("unreadable");
    expect(await app(() => Response.json({})).github.openIssue(4040, "acme/Web", 1)).toBe("unreadable");
    expect(await app(error("NOT_FOUND", ["repository", "issue"], { repository: { issue: null } })).github.openIssue(1001, "acme/Web", 1)).toBeNull();
    expect(await app(() => Response.json({ data: { repository: { issue: raw(1, "CLOSED") } } })).github.openIssue(1001, "acme/Web", 1)).toBeNull();
    expect(await app(() => Response.json({ data: { repository: { issue: raw(1) } } })).github.openIssue(1001, "acme/Web", 1)).toMatchObject({ number: 1 });
  });
});

describe("I2: 割り当ての外の主体", () => {
  const READS = ["projects.get", "repositories.list"];
  const WRITES: [string, object][] = [
    ["projects.update", { name: "x", version: 1 }],
    ["repositories.add", { github_repo: "acme/repo-3" }],
    ["repositories.remove", { repo_id: `repo_${uuid(1)}` }],
  ];

  it("どの操作でも、見えないプロジェクトは無いプロジェクトと同じ 404 になる", async () => {
    const w = world();
    const projectId = await w.created(["acme/repo-1"]);
    const outsiders = [human(OUTSIDER), delegation(OUTSIDER, [projectId]), delegation(OWNER, [`prj_${uuid(0xbeef)}`])];
    for (const principal of outsiders) {
      for (const [operation, extra] of [...READS.map((name): [string, object] => [name, {}]), ...WRITES]) {
        const keyed = OPERATIONS.find((o) => o.name === operation)!.idempotencyKey;
        const ask = (id: string) => w.one(principal, operation, { project_id: id, ...extra, ...(keyed ? { idempotency_key: w.key() } : {}) });
        const hidden = await ask(projectId);
        expect([operation, hidden]).toEqual([operation, failure(404, "not_found")]);
        expect(hidden).toEqual(await ask(NO_PROJECT));
      }
    }
    expect(await w.one(human(OUTSIDER), "github_installations.list", { team_id: TEAM })).toEqual(failure(404, "not_found"));
  });

  it("一覧の件数とログに、見えないプロジェクトの有無が出ない", async () => {
    const w = world();
    const outside = await w.one(human(OUTSIDER), "projects.list", { limit: 1 });
    const projectId = await w.created();
    w.lines.length = 0;
    // 割り当てができる前と後で、外の人の応答は 1 文字も変わらない
    expect(await w.one(human(OUTSIDER), "projects.list", { limit: 1 })).toEqual(outside);
    expect(await w.one(delegation(OWNER, [NO_PROJECT]), "projects.list", { limit: 1 })).toEqual(outside);
    expect(outside).toEqual({ ok: true, items: [], next_cursor: null });
    expect(w.lines.join("\n")).not.toContain(projectId);
  });

  it("索引に古い割り当てが残っていても、今の割り当ての外のプロジェクトを返さない", async () => {
    const w = world();
    const projectId = await w.created();
    w.seat(OTHER_TEAM, OUTSIDER, "owner");
    w.table.setIndex("projects", "team-projects", [{ current_team_id: OTHER_TEAM, project_id: projectId, name: "acme-web" }]);
    const result = await w.one(human(OUTSIDER), "projects.get", { project_id: projectId });
    expect(result).toEqual(failure(404, "not_found"));
  });
});

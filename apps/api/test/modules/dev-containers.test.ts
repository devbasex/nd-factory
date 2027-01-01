import type { DevContainer } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { bodyOf, fakeConnections, heartbeatBody, machineRowNow, MCH, newEnv, NOW, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH as WORLD_MCH, MEMBER, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, TEAM, world } from "./world.ts";
import { buildDevContainersWrite, devContainerDocumentPlaces } from "../../src/modules/local/dev-containers.ts";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { connectionCodec } from "@nd-factory/contracts/rows/local";

// 開発コンテナの一覧（#792）と、会話の表示の選び（#793）。dev-containers.md

const container = (name: string, state: DevContainer["state"] = "not_installed"): DevContainer => ({ docker_container_id: "a".repeat(64), name, source: { kind: "compose", name: "web" }, state });

const delegated = delegation(OWNER);
if (delegated.kind !== "delegation") throw new Error("委任でない");
const withMachines: Principal = { ...delegated, scope: { ...delegated.scope, localMachines: true } };

describe("dev_containers.list", () => {
  it("持ち主と、手元のマシンを選んだ委任だけが読める。最後に届いた一覧で置き換わり、まだ届いていなければ空", async () => {
    const w = world();
    const read = async (principal = human(OWNER)) => (await w.read(principal, "dev_containers.list", { machine_id: WORLD_MCH })).items;
    expect(await read()).toEqual([]);
    for (const items of [[container("old")], [container("dev-1"), container("dev-2", "stopped")]]) expect((await writeAtomically(w.db, [buildDevContainersWrite(WORLD_MCH, { items }, w.now.ms)])).ok).toBe(true);
    const row = { machine_id: WORLD_MCH, items: [{ ...container("dev-1"), requested: null }, { ...container("dev-2", "stopped"), requested: null }], reported_at: new Date(w.now.ms).toISOString() };
    expect(await read()).toEqual([row]);
    expect(await read(human(MEMBER))).toEqual([]);
    expect(await read(withMachines)).toEqual([row]);
    expect(await read(delegation(OWNER))).toEqual([]);
  });

  it("上限で切った残りの数を、届いたときだけ返す（#3931）", async () => {
    const w = world();
    const listed = async (report: { remaining?: number }) => {
      await writeAtomically(w.db, [buildDevContainersWrite(WORLD_MCH, { items: [container("dev-1")], ...report }, w.now.ms)]);
      return (await w.read(human(OWNER), "dev_containers.list", { machine_id: WORLD_MCH })).items[0];
    };
    expect(await listed({ remaining: 3 })).toMatchObject({ items: [{ name: "dev-1" }], remaining: 3 });
    expect(await listed({})).not.toHaveProperty("remaining");
  });
});

describe("dev_containers.update", () => {
  const ID = "a".repeat(64);
  const setup = async (items = [container("dev-1")]) => {
    const connections = fakeConnections();
    const w = world({ connections });
    w.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: WORLD_MCH, connection_id: "conn-1", connected_at: new Date(w.now.ms).toISOString(), expire_at: Math.floor(w.now.ms / 1000) + 3600 }));
    const report = async (next: readonly DevContainer[]) => expect((await writeAtomically(w.db, [buildDevContainersWrite(WORLD_MCH, { items: next }, w.now.ms)])).ok).toBe(true);
    await report(items);
    const update = (show: boolean, over: object = {}, principal = human(OWNER)) => w.call(principal, "dev_containers.update", { machine_id: WORLD_MCH, docker_container_id: ID, show, ...over }, false);
    const requested = async () => ((await w.read(human(OWNER), "dev_containers.list", { machine_id: WORLD_MCH })).items[0]?.["items"] as { requested: string | null }[]).map((c) => c.requested);
    const requests = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${WORLD_MCH}` })?.["dev_container_requests"];
    return { w, connections, report, update, requested, requests };
  };

  it("選びを行に残し、直後に一覧を読むと PC を起こす。nd ランタイムが済ませて知らせると、待ちの表示が消える。やめるときも同じ", async () => {
    const at = await setup();
    expect(await at.update(true)).toEqual({ ok: true, item: { machine_id: WORLD_MCH, docker_container_id: ID, show: true } });
    expect(at.requests()).toEqual([{ docker_container_id: ID, show: true, requested_at: new Date(at.w.now.ms).toISOString() }]);
    expect(await at.requested()).toEqual(["show"]);
    expect(at.connections.posted.map((p) => p.connectionId)).toEqual(["conn-1"]);
    const shown: DevContainer = { ...container("dev-1", "shown"), container_id: "dev-1-a1b2c3" };
    await at.report([shown]);
    expect(await at.requested()).toEqual([null]);
    await at.update(false);
    expect(await at.requested()).toEqual(["hide"]);
    await at.report([container("dev-1")]);
    expect(await at.requested()).toEqual([null]);
  });

  it("選んでから時間がたった後と、できない理由が届いた後は、PC を起こさない", async () => {
    const at = await setup();
    await at.update(true);
    at.w.now.ms += 10_000;
    expect(await at.requested()).toEqual(["show"]);
    at.w.now.ms -= 10_000;
    await at.report([container("dev-1", "install_failed")]);
    expect(await at.requested()).toEqual([null]);
    expect(at.connections.posted).toEqual([]);
    // 置けずにやり直している間も、やめられる
    await at.update(false);
    expect(await at.requested()).toEqual(["hide"]);
  });

  it("マシンの一覧に無いコンテナの ID と、ほかの人のマシンは 404 にし、何も残さない。委任した AI は打てない", async () => {
    const at = await setup();
    expect(await at.update(true, { docker_container_id: "b".repeat(64) })).toEqual(refusal(404, "not_found"));
    expect(await at.update(true, {}, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await at.update(true, {}, withMachines)).not.toMatchObject({ ok: true });
    expect(at.requests()).toBeUndefined();
  });
});

describe("開発コンテナに渡す共有文書の置き場（#863）", () => {
  const WEB = "https://nd.example.com";
  const SHOWN: DevContainer = { ...container("dev-1", "shown"), container_id: "dev-1-a1b2c3" };
  const setup = async (items: readonly DevContainer[] = [SHOWN]) => {
    const w = world();
    w.project(OTHER_PRJ, OTHER_TEAM, { shared_documents: { github_repo: "acme/secret", installation_id: 1001 } });
    await writeAtomically(w.db, [buildDevContainersWrite(WORLD_MCH, { items }, w.now.ms)]);
    // マシンの API の関数に許した表だけに触れる
    const places = (enabled_team_ids?: string[]) => devContainerDocumentPlaces(grantedDb(w.db), { machine_id: WORLD_MCH, user_id: OWNER, ...(enabled_team_ids === undefined ? {} : { enabled_team_ids }) } as never, WEB);
    const ids = async (enabled?: string[]) => (await places(enabled))?.map((p) => p.project_id);
    return { w, places, ids };
  };

  it("持ち主に見えるプロジェクトの置き場と、登録したリポジトリを返す。席の無いチームの分は返さない", async () => {
    const at = await setup();
    const place = { web_origin: WEB, team_id: TEAM, project_id: PRJ, github_repo: null, repositories: expect.arrayContaining(["acme/Web"]) as unknown };
    expect(await at.places()).toEqual([place]);
    at.w.project(PRJ, TEAM, { shared_documents: { github_repo: "acme/shared", installation_id: 1001 } });
    expect(await at.places()).toEqual([{ ...place, github_repo: "acme/shared" }]);
  });

  it("席があっても、このマシンで使用しないチームの分は返さない。席を失ったチームの分も返さない", async () => {
    const at = await setup();
    at.w.seat(OTHER_TEAM, OWNER, "member");
    expect(new Set(await at.ids())).toEqual(new Set([PRJ, OTHER_PRJ]));
    expect(await at.ids([TEAM])).toEqual([PRJ]);
    expect(await at.ids([])).toEqual([]);
    await at.w.unseat(TEAM, OWNER);
    expect(await at.ids([TEAM])).toEqual([]);
  });

  it.each<[string, DevContainer[]]>([
    ["表示していない", [container("dev-1")]],
    ["前の手順で設置した", [container("dev-1", "shown")]],
    ["1 つも無い", []],
  ])("nd ランタイムが置ける、表示している開発コンテナが無ければ null: %s", async (_name, items) => {
    expect(await (await setup(items)).places()).toBeNull();
  });

  it("ハートビートの応答には、表示を知らせたその回から載せる。表示していなければ、一時停止の間も載せない", async () => {
    const e = await newEnv();
    const first = await register(e, { dev_containers: [container("dev-1")] });
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(bodyOf(second)).not.toHaveProperty("dev_container_document_places");
    const third = await send(e, { token: String(bodyOf(second)["token"]), nonce: second.headers["DPoP-Nonce"] ?? "", body: heartbeatBody({ dev_containers: [SHOWN] }) });
    expect(bodyOf(third)["dev_container_document_places"]).toEqual([]);
    const paused = await send(e, { token: String(bodyOf(third)["token"]), nonce: third.headers["DPoP-Nonce"] ?? "", body: heartbeatBody({ paused: true }) });
    expect(paused.statusCode).toBe(200);
    expect(bodyOf(paused)).not.toHaveProperty("dev_container_document_places");
  });
});

describe("ハートビートの dev_containers", () => {
  const rowOf = (e: Awaited<ReturnType<typeof newEnv>>) => e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "DEV_CONTAINERS" });

  it("載った一覧を残し、載らない回は前の値を保つ。一時停止の間に載せた要求は断る", async () => {
    const e = await newEnv();
    const first = await register(e, { dev_containers: [container("dev-1")] });
    expect(rowOf(e)).toMatchObject({ items: [container("dev-1")], reported_at: new Date(NOW).toISOString() });
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    expect(rowOf(e)).toMatchObject({ items: [container("dev-1")] });
    const paused = await send(e, { token: String(bodyOf(second)["token"]), nonce: second.headers["DPoP-Nonce"] ?? "", body: heartbeatBody({ paused: true, dev_containers: [container("dev-2")] }) });
    expect(paused.statusCode).toBe(400);
    expect(rowOf(e)).toMatchObject({ items: [container("dev-1")] });
    expect(machineRowNow(e)).toMatchObject({ paused: false });
  });

  it("残りの数を一覧と一緒に残す。載せない報告も断らずに受け、前の数を残さない（#3931）", async () => {
    const e = await newEnv();
    const first = await register(e, { dev_containers: [container("dev-1")], dev_containers_remaining: 3 });
    expect(rowOf(e)).toMatchObject({ items: [container("dev-1")], remaining: 3 });
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody({ dev_containers: [container("dev-2")] }) });
    expect(second.statusCode).toBe(200);
    expect(rowOf(e)).toMatchObject({ items: [container("dev-2")] });
    expect(rowOf(e)).not.toHaveProperty("remaining");
  });

  it("送信と回答の許しをマシンの行に残す。載せない前の版に戻ったら、許していないものに戻す（#794）", async () => {
    const e = await newEnv();
    const first = await register(e, { dev_container_input: true });
    expect(machineRowNow(e)).toMatchObject({ dev_container_input: true });
    expect((await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() })).statusCode).toBe(200);
    expect(machineRowNow(e)).toMatchObject({ dev_container_input: false });
  });

  it("持ち主の選びを応答で渡す。知らせた一覧から消えたコンテナの選びは落とす", async () => {
    const e = await newEnv();
    const first = await register(e, { dev_containers: [container("dev-1")] });
    const wanted = [{ docker_container_id: "a".repeat(64), show: true, requested_at: new Date(NOW).toISOString() }];
    e.table.seed("local", { ...machineRowNow(e), dev_container_requests: wanted } as never);
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(bodyOf(second)["dev_containers_wanted"]).toEqual(wanted);
    const third = await send(e, { token: String(bodyOf(second)["token"]), nonce: second.headers["DPoP-Nonce"] ?? "", body: heartbeatBody({ dev_containers: [] }) });
    expect(third.statusCode).toBe(200);
    expect(bodyOf(third)["dev_containers_wanted"]).toBeUndefined();
    expect(machineRowNow(e)).toMatchObject({ dev_container_requests: [] });
  });
});

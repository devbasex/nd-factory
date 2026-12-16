import type { DevContainer } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { bodyOf, heartbeatBody, machineRowNow, MCH, newEnv, NOW, register, send } from "./machine-harness.ts";
import { delegation, human, MCH as WORLD_MCH, MEMBER, OWNER, world } from "./world.ts";
import { buildDevContainersWrite } from "../../src/modules/local/dev-containers.ts";
import { writeAtomically } from "@nd-factory/core/conditional-write";

// 開発コンテナの一覧（#792。machines.md の「開発コンテナの一覧」）

const container = (name: string, state: DevContainer["state"] = "not_installed"): DevContainer => ({ docker_container_id: "a".repeat(64), name, source: { kind: "compose", name: "web" }, state });

const delegated = delegation(OWNER);
if (delegated.kind !== "delegation") throw new Error("委任でない");
const withMachines: Principal = { ...delegated, scope: { ...delegated.scope, localMachines: true } };

describe("dev_containers.list", () => {
  it("持ち主と、手元のマシンを選んだ委任だけが読める。最後に届いた一覧で置き換わり、まだ届いていなければ空", async () => {
    const w = world();
    const read = async (principal = human(OWNER)) => (await w.read(principal, "dev_containers.list", { machine_id: WORLD_MCH })).items;
    expect(await read()).toEqual([]);
    for (const items of [[container("old")], [container("dev-1"), container("dev-2", "stopped")]]) expect((await writeAtomically(w.db, [buildDevContainersWrite(WORLD_MCH, items, w.now.ms)])).ok).toBe(true);
    const row = { machine_id: WORLD_MCH, items: [container("dev-1"), container("dev-2", "stopped")], reported_at: new Date(w.now.ms).toISOString() };
    expect(await read()).toEqual([row]);
    expect(await read(human(MEMBER))).toEqual([]);
    expect(await read(withMachines)).toEqual([row]);
    expect(await read(delegation(OWNER))).toEqual([]);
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
});

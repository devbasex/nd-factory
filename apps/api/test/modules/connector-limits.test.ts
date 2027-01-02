import { writeRow } from "@nd-factory/contracts/row-codec";
import { type ConnectorConnectionRow, connectorConnectionWriterOf, connectorLimitKey } from "@nd-factory/contracts/rows/connectors";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { API_FN_CONNECTOR_GRANTS, MACHINE_API_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { readUsableConnector } from "../../src/modules/local/connector-proofs.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { AT, base, CNN } from "./connector-harness.ts";
import { delegation, human, MEMBER, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// チームの上限の操作（docs/nd-factory/connector-connections.md の「チームの上限の操作」）。偽にするのは表の中身だけである

const [ME, HIM] = [human(OWNER), human(MEMBER)];
type Change = { limit: "stopped" | "read_only" | null; version: number | null };
const STOP: Change = { limit: "stopped", version: null };

function setup({ on = ["connectors", "connectors.notion"] }: { on?: readonly string[] } = {}) {
  const w = world();
  // 種類のトグルの既定は種類ごとに違うので、On にしないものは Off と書く
  for (const name of ["connectors", "connectors.notion", "connectors.figma"]) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: on.includes(name), updated_at: AT }));
  // 書ける接続を、本人が 2 つのチームに 1 つずつ持つ
  for (const [connection_id, team_id] of [[CNN, TEAM], [`cnn_${uuid(0x63)}`, OTHER_TEAM]] as const) {
    const connection: ConnectorConnectionRow = { ...base, connection_id, holder_id: MEMBER, connector: "notion", app: { kind: "auto", client_id: "acme-client" }, access: "write", state: "connected", team_id, connected_at: AT, updated_at: AT };
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf(connection), connection));
  }
  // 表 connectors は、スタックが api-fn に許す操作の外を拒む
  const others = Object.fromEntries(["users", "teams", "projects", "saas", "audit", "idempotency", "secrets", "local"].map((name) => [name, [...MACHINE_API_GRANTS.local!]]));
  Object.assign(w.deps, { db: grantedDb(w.db, { ...others, connectors: API_FN_CONNECTOR_GRANTS }) });

  const flags = featureFlagsOf(w.db, w.clock, w.log);
  return {
    ...w,
    update: (item: Change, by: Principal = ME, connector = "notion") => w.read(by, "connector_limits.update", { team_id: TEAM, connector, ...item }),
    list: (by: Principal = ME) => w.read(by, "connector_limits.list", { team_id: TEAM }),
    row: () => w.table.row("connectors", connectorLimitKey({ holder_id: TEAM, connector: "notion" })),
    /** 中継が呼び出しのたびに行う確かめを、そのチームのセッションから行う */
    usable: async (teamId = TEAM) => {
      const found = await readUsableConnector(w.db, w.log, flags, { userId: MEMBER, sessionId: SES, team: { kind: "team", teamId }, projectId: PRJ, isMission: false }, "notion", async () => false);
      return found.ok ? found.access : found.refusal;
    },
  };
}

describe("チームの上限", () => {
  it("オーナーが止めると、メンバーの次の呼び出しから、そのチームのセッションでだけ使えない", async () => {
    const w = setup();
    expect(await w.usable()).toBe("write");
    expect(await w.update(STOP)).toEqual({ ok: true, item: { connector: "notion", limit: "stopped", version: 1 } });
    expect(await w.usable()).toBe("stopped_by_team");
    expect(await w.usable(OTHER_TEAM)).toBe("write");
    expect(w.row()).toMatchObject({ updated_by: OWNER });
  });

  it("読むだけにすると、書ける接続も読むだけになり、上限を外すと行が消えて元に戻る", async () => {
    const w = setup();
    await w.update(STOP);
    expect(await w.update({ limit: "read_only", version: 1 })).toMatchObject({ ok: true, item: { limit: "read_only", version: 2 } });
    expect(await w.usable()).toBe("read");
    expect(await w.update({ limit: null, version: 2 })).toEqual({ ok: true, item: { connector: "notion", limit: null, version: null } });
    expect(await w.usable()).toBe("write");
    expect(w.row()).toBeUndefined();
    expect(await w.update({ limit: null, version: null })).toMatchObject({ ok: true });
  });

  it("メンバーは、上限の無い種類も含めて読めるが、変えられない。委任も変えられず、チームの外の人には見えない", async () => {
    const w = setup();
    const outsider = human(OUTSIDER);
    expect(await w.list(HIM)).toMatchObject({ ok: true, items: [{ connector: "notion", limit: null, version: null }] });
    await w.update(STOP);
    expect(await w.list(HIM)).toMatchObject({ items: [{ connector: "notion", limit: "stopped", version: 1 }] });
    const before = w.row();
    const change: Change = { limit: null, version: 1 };
    expect(await w.update(change, HIM)).toEqual(refusal(403, "role_insufficient"));
    expect(await w.update(change, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect([await w.update(change, outsider), await w.list(outsider)]).toEqual(Array(2).fill(refusal(404, "not_found")));
    expect(w.row()).toEqual(before);
  });

  it("読んだ後に変わっていれば、上書きせずに断る", async () => {
    const w = setup();
    await w.update(STOP);
    for (const version of [null, 2]) expect(await w.update({ limit: "read_only", version })).toEqual(refusal(409, "version_mismatch"));
    expect(w.row()).toMatchObject({ limit: "stopped" });
  });

  it.each([["全体", ["connectors.notion"]], ["種類", ["connectors"]]])("%sのトグルが Off の間は、読む操作も変える操作も断る", async (_name, on) => {
    const w = setup({ on });
    expect([await w.list(), await w.update(STOP)]).toEqual(Array(2).fill(refusal(404, "feature_disabled")));
    expect(w.row()).toBeUndefined();
  });
});

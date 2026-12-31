import { heartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { patched, readContainer } from "../../src/modules/local/containers.ts";
import { refusalsHeartbeat } from "../../src/modules/local/session-refusals.ts";
import { bodyOf, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, OWNER as ENDPOINT_OWNER, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, PRJ, SES, TEAM, uuid, world } from "./world.ts";

// 会話へ知らせた断りを行に残し、持ち主にだけ返す（#3830。docs/nd-factory/refusal-rules.md の「理由を出す相手」）

const AT = "2026-12-01T00:00:00.000Z";
const LATER = "2026-12-01T00:05:00.000Z";
const session = SES as Id<"ses">;
const REFUSED = { reason: "body_invalid", next: "fix", told_at: AT } as const;
const OTHER = { reason: "not_found", next: "none", told_at: LATER } as const;
type Who = Parameters<ReturnType<typeof world>["read"]>[0];

const setup = () => {
  const w = world();
  w.machine(MCH, OWNER, { containers: "ready" });
  w.session();
  const report = (...refusals: (typeof REFUSED | typeof OTHER | (Omit<typeof REFUSED, "told_at"> & { told_at: string }))[]) => refusalsHeartbeat(w.db, MCH, refusals.map((one) => ({ session_id: session, ...one })), w.now.ms);
  const listed = async (who: Who = human(OWNER)) => (await w.read(who, "session_containers.list", {})) as unknown as { items: Record<string, unknown>[] };
  const shown = async (who?: Who) => (await listed(who)).items.find((row) => row["session_id"] === SES)?.["refusals"];
  return { ...w, report, listed, shown };
};

describe("持ち主の一覧に出す断り", () => {
  it("同じ断りが繰り返し届いても 1 つだけで、行も書き直さない。違う理由は並べる", async () => {
    const at = setup();
    await at.report(REFUSED);
    const rows = at.table.rows("local");
    await at.report(REFUSED);
    expect(at.table.rows("local")).toEqual(rows);
    expect(await at.shown()).toEqual([REFUSED]);
    await at.report(OTHER, REFUSED);
    expect(await at.shown()).toEqual([REFUSED, OTHER]);
  });

  it("同じ理由と次にすることがもう一度起きたら、1 つのまま時刻だけを新しくする", async () => {
    const at = setup();
    await at.report(REFUSED);
    await at.report({ ...REFUSED, told_at: LATER });
    expect(await at.shown()).toEqual([{ ...REFUSED, told_at: LATER }]);
  });

  it("持ち主でない人・委任の AI の応答には、理由も次にすることも出ない", async () => {
    const at = setup();
    await at.report(REFUSED);
    for (const who of [human(MEMBER), delegation(OWNER)]) expect(JSON.stringify(await at.listed(who))).not.toContain("body_invalid");
    expect(await at.shown()).toEqual([REFUSED]);
  });

  it("止まった後も残り、再開を始めると消える", async () => {
    const at = setup();
    await at.report(REFUSED);
    const move = async (state: "stopped" | "resuming") => {
      const item = patched((await readContainer(at.db, MCH, SES))!, { state }, LATER);
      await at.db.transactWrite([item] as never);
    };
    await move("stopped");
    expect(await at.shown()).toEqual([REFUSED]);
    await move("resuming");
    expect(await at.shown()).toBeUndefined();
  });
});

describe("ハートビートの要求の経路", () => {
  const start = async () => {
    const e = await newEnv();
    e.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: ENDPOINT_OWNER, role: "owner", added_at: AT }));
    let { token, nonce } = await register(e);
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: session, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT }));
    const beat = async (over: Record<string, unknown> = {}) => {
      const response = await send(e, { path: "/v1/machine/heartbeats/create", body: heartbeatBody(over), token, nonce, version: "2026.1224.1200" });
      token = String(bodyOf(response)["token"] ?? token);
      nonce = response.headers["DPoP-Nonce"] ?? nonce;
      return response.statusCode;
    };
    return { beat, held: () => e.table.row("local", { pk: `MACHINE#${ENDPOINT_MCH}`, sk: `CONTAINER#${SES}` })?.["refusals"] };
  };

  it.each([false, true])("届いた断りを行に残す（送信の一時停止: %s）", async (paused) => {
    const at = await start();
    expect(await at.beat({ paused, session_refusals: [{ session_id: SES, ...REFUSED }] })).toBe(200);
    expect(at.held()).toEqual([REFUSED]);
  });

  it("項目を送らない前の版のハートビートも受け、行に何も足さない", async () => {
    const at = await start();
    expect(await at.beat()).toBe(200);
    expect(at.held()).toBeUndefined();
  });

  it("このマシンに無いセッションの断りは、どの行にも書かない", async () => {
    const at = await start();
    expect(await at.beat({ session_refusals: [{ session_id: `ses_${uuid(0x99)}`, ...REFUSED }] })).toBe(200);
    expect(at.held()).toBeUndefined();
  });

  it.each([
    ["中身", { content: "計画の文" }],
    ["文", { message: "直してください" }],
    ["コードの形でない理由", { reason: "直して ください" }],
  ])("理由のコードと次にすることのほか（%s）は、形が断る", (_name, over) => {
    const parsed = (more: object) => heartbeatRequest.safeParse(heartbeatBody({ session_refusals: [{ session_id: SES, ...REFUSED, ...more }] })).success;
    expect([parsed({}), parsed(over)]).toEqual([true, false]);
  });
});

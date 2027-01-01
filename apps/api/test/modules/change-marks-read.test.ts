import { operationByName } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { conversationColumn, machineMarkCodec, type MachineMarkRow, sessionMarkCodec, type SessionMarkRow } from "@nd-factory/contracts/rows/local/change-marks";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { dispatch } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { loginOf, meterOf } from "./read-units-harness.ts";
import { delegation, human, id, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OTHER_PRJ, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 変化の印を読む操作 change_marks.get（docs/nd-factory/detail/machines.md の「変化の印の読み出し」）

type World = ReturnType<typeof world>;
const BEAT = new Date(T0 - 1_000).toISOString();
const DUE = new Date(T0 + 60_000).toISOString();
const HIDDEN = `ses_${uuid(0x61)}` as const;
const UNKNOWN = `ses_${uuid(0x62)}` as const;
const COMMON = { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, user_id: OWNER } as const;
const NUMBERS = { talk: 5, usage: 6, inputs: 7, cards: 8 };

const pcMark = (w: World, talks: Readonly<Record<string, number>> = {}, over: Partial<MachineMarkRow> = {}) =>
  w.table.seed("local", {
    ...writeRow(machineMarkCodec, { ...COMMON, machines: 11, containers: 12, status: 13, queues: 14, approvals: 15, asks: 16, last_heartbeat_at: BEAT, running_team_ids: [TEAM], next_triage_due_at: DUE, ...over }),
    ...Object.fromEntries(Object.entries(talks).map(([container, number]) => [conversationColumn(container), number])),
  });
const sessionMark = (w: World, container_id: string, over: Partial<SessionMarkRow> = {}) => w.table.seed("local", writeRow(sessionMarkCodec, { ...COMMON, container_id, ...NUMBERS, ...over }));

// 自分の手元のマシンも選んだ委任。projects は、名指しで選んだプロジェクト
const agent = (projects: readonly (typeof PRJ)[] = [PRJ]): Principal => {
  const base = delegation(OWNER) as Extract<Principal, { kind: "delegation" }>;
  return { ...base, scope: { ...base.scope, projectIds: [...projects], localMachines: true } } as Principal;
};
const marksOf = (w: World, who: Principal, item: object = {}) => w.read(who, "change_marks.get", { machine_id: MCH, ...item });

// 見せてよいセッションと、名指しで選んでいないプロジェクトの相談のセッションが動いている PC
function running() {
  const w = world();
  w.session({ session_id: SES });
  w.session({ session_id: HIDDEN, project_id: OTHER_PRJ, consultation: { theme_id: `thm_${uuid(1)}`, web: true, materials: [] } });
  pcMark(w, { [SES]: 21, [HIDDEN]: 22 });
  sessionMark(w, SES);
  sessionMark(w, HIDDEN);
  return w;
}

describe("本人のログイン", () => {
  it.each([
    ["user", "api"],
    ["mcp", "mcp"],
  ] as const)("入口 %s から、asks を除く番号・時刻・期限・指したセッションの番号を同じ形で返す", async (endpoint, channel) => {
    const w = running();
    const result = await dispatch(
      { endpoint, channel, operation: "change_marks.get", token: null, principal: human(OWNER), items: [{ machine_id: MCH, container_ids: [SES, UNKNOWN] }], requestId: "req-1", remainingMs: () => 10_000 },
      w.deps,
    );
    const answer = result.kind === "items" ? result.items[0] : result;
    // 余分な項目があれば落ちるよう、全体を比べる（asks とチームの ID を返さない）
    expect(answer).toEqual({
      ok: true,
      item: {
        machine_id: MCH,
        state: "marked",
        last_heartbeat_at: BEAT,
        numbers: { machines: 11, containers: 12, status: 13, queues: 14, approvals: 15 },
        next_triage_due_at: DUE,
        conversations: [
          { container_id: SES, number: 21 },
          { container_id: HIDDEN, number: 22 },
        ],
        sessions: [
          { container_id: SES, numbers: NUMBERS },
          { container_id: UNKNOWN, numbers: null },
        ],
      },
    });
    expect((operationByName("change_marks.get")?.result as z.ZodType).safeParse(answer).success).toBe(true);
  });

  it("印の行が無いか、持ち主がまだ入っていない PC は unmarked", async () => {
    const w = world();
    const unmarked = { ok: true, item: { machine_id: MCH, state: "unmarked", last_heartbeat_at: null, conversations: [], sessions: [{ container_id: SES, numbers: null }] } };
    expect(await marksOf(w, human(OWNER), { container_ids: [SES] })).toEqual(unmarked);
    pcMark(w, { [SES]: 21 }, { user_id: undefined });
    expect(await marksOf(w, human(OWNER), { container_ids: [SES] })).toEqual(unmarked);
  });

  it("まだ進んでいない番号は 0、期限の過ぎたセッションの印は無いのと同じ null", async () => {
    const w = world();
    pcMark(w, {}, { approvals: undefined, next_triage_due_at: undefined });
    sessionMark(w, SES, { cards: undefined });
    sessionMark(w, HIDDEN, { expire_at: Math.floor(T0 / 1_000) - 1 });
    const { item } = await marksOf(w, human(OWNER), { container_ids: [SES, HIDDEN] });
    expect(item).toMatchObject({ numbers: { approvals: 0 }, sessions: [{ numbers: { ...NUMBERS, cards: 0 } }, { numbers: null }] });
    expect(item).not.toHaveProperty("next_triage_due_at");
  });

  it("ほかの人の PC は、印があってもなくても、無い PC・登録を解除した PC と同じ 404", async () => {
    const w = world();
    const get = (machine_id: string) => marksOf(w, human(OWNER), { machine_id });
    expect(await get(MEMBER_MCH)).toEqual(refusal(404, "not_found"));
    pcMark(w, {}, { machine_id: MEMBER_MCH, user_id: MEMBER });
    w.machine(MCH2, OWNER, { state: "deleted" });
    for (const machine of [MEMBER_MCH, id("mch", 99), MCH2]) expect(await get(machine)).toEqual(refusal(404, "not_found"));
  });
});

describe("委任", () => {
  it("見せてよいセッションの番号と最後のハートビートの時刻だけを返し、PC の番号と捌く期限を返さない", async () => {
    expect(await marksOf(running(), agent(), { container_ids: [SES] })).toEqual({
      ok: true,
      item: { machine_id: MCH, state: "marked", last_heartbeat_at: BEAT, conversations: [{ container_id: SES, number: 21 }], sessions: [{ container_id: SES, numbers: NUMBERS }] },
    });
  });

  it("見せないセッションは、ID も本数も動きも出さず、指しても無い ID と同じになる", async () => {
    const w = running();
    const ask = async (container: string) => JSON.stringify(await marksOf(w, agent(), { container_ids: [container] })).replaceAll(container, "<指した ID>");
    const before = await ask(HIDDEN);
    expect(before).toBe(await ask(UNKNOWN));
    expect(JSON.stringify(await marksOf(w, agent()))).not.toContain(HIDDEN);
    // 見せないセッションだけが動く
    pcMark(w, { [SES]: 21, [HIDDEN]: 30 }, { machines: 90, containers: 91, status: 92, queues: 93, approvals: 94, next_triage_due_at: null });
    sessionMark(w, HIDDEN, { talk: 50 });
    expect(await ask(HIDDEN)).toBe(before);
  });

  it("コンテナの行を読めないセッションの番号も返さない", async () => {
    const w = running();
    pcMark(w, { [SES]: 21, [UNKNOWN]: 23 });
    sessionMark(w, UNKNOWN);
    const { item } = await marksOf(w, agent(), { container_ids: [UNKNOWN] });
    expect(item).toMatchObject({ conversations: [{ container_id: SES, number: 21 }], sessions: [{ container_id: UNKNOWN, numbers: null }] });
  });

  // 印より先にコンテナの行を読むと、間に始まったセッションを見せないと決められない
  it("コンテナの行は、印を読み終えた後に強整合で読む", async () => {
    const w = running();
    const reads: string[] = [];
    const { get, query } = w.db;
    Object.assign(w.db, {
      get: (...args: Parameters<typeof get>) => (reads.push(String(args[1].sk).split("#")[0] ?? ""), get(...args)),
      query: (...args: Parameters<typeof query>) => {
        const { partition, sort } = args[1];
        if (String(partition.value).startsWith("MACHINE#")) reads.push(`${JSON.stringify(sort).includes("CONTAINER#") ? "CONTAINER" : "?"} ${args[2].consistent}`);
        return query(...args);
      },
    });
    await marksOf(w, agent(), { container_ids: [SES] });
    expect(reads.lastIndexOf("MARK")).toBeLessThan(reads.indexOf("CONTAINER true"));
    expect(reads).not.toContain("CONTAINER false");
  });

  it("名指しで選んだプロジェクトのセッションは返す", async () => {
    const { item } = await marksOf(running(), agent([PRJ, OTHER_PRJ]), { container_ids: [HIDDEN] });
    expect(item).toMatchObject({ conversations: [{ container_id: SES }, { container_id: HIDDEN, number: 22 }], sessions: [{ container_id: HIDDEN, numbers: NUMBERS }] });
  });

  it("手元のマシンを選んでいない委任には 404、PC だけを選んだ委任には返す", async () => {
    expect(await marksOf(running(), delegation(OWNER))).toEqual(refusal(404, "not_found"));
    expect(await marksOf(running(), agent([]))).toMatchObject({ ok: true, item: { state: "marked" } });
  });
});

describe("最終閲覧時刻", () => {
  const readAt = (w: World) => w.table.row("local", { pk: `USER#${OWNER}`, sk: "LOCAL_READ" })?.["read_at"];
  const NOW = new Date(T0).toISOString();

  const TOGGLES = [
    ["だれも切り替えていない（既定の On）", undefined, undefined],
    ["Off", false, NOW],
  ] as const;
  it.each(TOGGLES)("トグル change_marks が%sのとき、本人が change_marks.get を読むと書き、local_sessions.list は Off の間だけ書く", async (_name, on, listedAt) => {
    const readBy = async (operation: string, item: object) => {
      const w = running();
      if (on !== undefined) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "change_marks", on, updated_at: NOW }));
      expect(await w.read(human(OWNER), operation, item)).toMatchObject({ ok: true });
      return readAt(w);
    };
    expect(await readBy("change_marks.get", { machine_id: MCH })).toBe(NOW);
    expect(await readBy("local_sessions.list", {})).toBe(listedAt);
  });

  it("印がまだ無い PC を読んでも、ミッションの証明で読んでも書く", async () => {
    const [w, by] = [world(), running()];
    await marksOf(w, human(OWNER));
    await marksOf(by, mission(OWNER));
    expect([readAt(w), readAt(by)]).toEqual([NOW, NOW]);
  });

  it("委任の読み出しと、404 の読み出しは書かない", async () => {
    const w = running();
    await marksOf(w, agent());
    await marksOf(w, human(OWNER), { machine_id: MEMBER_MCH });
    expect(readAt(w)).toBeUndefined();
  });
});

// 認証 1、PC の印 2 台、セッションの印、最終閲覧時刻（docs/nd-factory/detail/cost.md の「変わったときの読み直し」）
it.each([
  ["会話を開いているページ", [{ machine_id: MCH, container_ids: [SES] }, { machine_id: MCH2, container_ids: [] }]],
  ["会話を開いていないページ", [{ machine_id: MCH }, { machine_id: MCH2 }]],
])("%s が 2 台の PC の印を読む 1 回は、3.5 単位", async (_, items) => {
  const w = running();
  pcMark(w, {}, { machine_id: MCH2 });
  // 10 秒以内に書いてあれば、最終閲覧時刻は読むだけで終わる
  await marksOf(w, human(OWNER));
  const meter = meterOf(w.db);
  const result = await dispatch({ endpoint: "user", channel: "screen", operation: "change_marks.get", token: "header.claims.signature", items, requestId: "req-1", remainingMs: () => 10_000 }, { ...w.deps, auth: loginOf(w) });
  expect(result).toMatchObject({ kind: "items", items: [{ ok: true }, { ok: true }] });
  expect(meter.units).toBe(3.5);
});

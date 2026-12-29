import { S3Client } from "@aws-sdk/client-s3";
import { sessionCarryCompleteResponse, sessionCarryCreateResponse, sessionCarryGetResponse, sessionCarrySettleResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, type MachineRow, SESSION_CARRY_KEEP_MS, sessionCarryCodec, sessionCarryExpireAt, type SessionCarryRow, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { containersHeartbeat, restedResumes, sessionsResume } from "../../src/modules/local/containers.ts";
import type { LocalDeps } from "../../src/modules/local/index.ts";
import { type CarryAnswer, type CarryStore, completeCarry, createCarry, createCarryStore, getCarry, purgeExpiredCarries, removeMachineCarries, settleCarry } from "../../src/modules/local/session-carries.ts";
import { claimSession } from "../../src/modules/local/session-moves.ts";
import { bodyOf, MCH as ENDPOINT_MCH, newEnv, NOW, machineRowOf, register, send } from "./machine-harness.ts";
import { human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// 再開用のコピーの受け渡しと、消す時（#2257。docs/nd-factory/session-move.md の「コピーの受け渡し」「置き場と消える時」）。MCH が元の PC、MCH2 が移す先

const session = SES as Id<"ses">;
const MCH3 = "mch_01890a5d-ac96-774b-bcce-00000000a003" as Id<"mch">;
const flagRow = (on: boolean, updated_at: string) => writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_move", on, updated_at });

// 置き場を手元の Map で代える。値は置いた大きさ
function fakeCarryStore() {
  const objects = new Map<string, number>();
  const fail = { remove: false };
  const store: CarryStore = {
    uploadTarget: async (key, bytes) => ({ url: "https://carry.example.com/", fields: { key, "X-Amz-Signature": "signed-upload", bytes: String(bytes) } }),
    downloadUrl: async (key) => `https://carry.example.com/${key}?X-Amz-Signature=signed-download`,
    remove: async (key) => {
      if (fail.remove) throw new Error("置き場に届かない");
      objects.delete(key);
    },
  };
  return { objects, store, fail };
}

const setup = ({ on = true }: { on?: boolean } = {}) => {
  const { objects, store, fail } = fakeCarryStore();
  const lines: string[] = [];
  const log = { info: () => {}, warn: (message: string) => void lines.push(message), error: () => {} } as never;
  const carries = { store, log };
  const w = world({ carries });
  const iso = (ms = w.now.ms) => new Date(ms).toISOString();
  w.table.seed("saas", flagRow(on, iso()));
  for (const machine of [MCH, MCH2, MCH3]) w.machine(machine, OWNER, { containers: "ready", runtime_features: ["session_move"] });
  w.machine(MEMBER_MCH, MEMBER, { containers: "ready", runtime_features: ["session_move"] });
  w.session({ state: "stopped", generation: 4 });
  const deps: LocalDeps = { flags: { isOn: async () => on }, carries };
  const owned = (machine_id: Id<"mch">, user_id: Id<"usr"> = OWNER) => ({ machine_id, user_id });
  // 書き込みは、マシンの API と同じく 1 回のトランザクションで確定させてから続きを行う
  const settled = async (asked: Promise<CarryAnswer>) => {
    const answered = await asked;
    if ("refused" in answered) return answered.refused;
    if (answered.writes.length > 0 && !(await writeAtomically(w.db, answered.writes)).ok) return "conflict";
    await answered.afterCommit?.();
    return answered.body;
  };
  const rowOf = (machine: Id<"mch">) => w.table.row("local", { pk: `MACHINE#${machine}`, sk: `CONTAINER#${SES}` }) as unknown as SessionContainerRow;
  const carryOf = (machine: Id<"mch"> = MCH) => w.table.row("local", { pk: `MACHINE#${machine}`, sk: `CARRY#${SES}` }) as unknown as SessionCarryRow | undefined;
  const partOf = (part: "first" | "rest", created_at: string, over: object = {}) => ({ session_id: session, generation: rowOf(MCH)?.generation, part, created_at, bytes: part === "first" ? 70 : 440, omitted: 1, ...(part === "first" ? { recipients: [MCH2] } : {}), ...over }) as Parameters<typeof createCarry>[3];
  const create = (request: Parameters<typeof createCarry>[3], machine = owned(MCH)) => settled(createCarry(deps, w.db, machine, request, w.now.ms));
  const complete = (request: Parameters<typeof createCarry>[3], machine = owned(MCH)) => settled(completeCarry(deps, w.db, machine, request, w.now.ms));
  // 渡された送り先の、置き場のキー
  const keyFor = async (request: Parameters<typeof createCarry>[3]) => {
    const target = await create(request);
    if (typeof target === "string") throw new Error(`送り先を渡さない: ${target}`);
    const response = sessionCarryCreateResponse.parse({ ...target, request_interval_seconds: 60 });
    if (response.result !== "ready") throw new Error("送り先を渡さない");
    return response.fields.find((f) => f.name === "key")?.value ?? "";
  };
  // 送り先を受け取り、置き、置き終えたと知らせる
  const upload = async (part: "first" | "rest", created_at = iso(), over: object = {}) => {
    const request = partOf(part, created_at, over);
    objects.set(await keyFor(request), request.bytes);
    return complete(request);
  };
  const get = (part: "first" | "rest", machine = owned(MCH2), generation = rowOf(MCH2)?.generation ?? 1) => settled(getCarry(deps, w.db, machine, { session_id: session, generation, part }, w.now.ms));
  const settle = (machine = owned(MCH2), generation = rowOf(MCH2)?.generation ?? 1) => settled(settleCarry(deps, w.db, machine, { session_id: session, generation }));
  const change = (kind: string, machine_id: Id<"mch">, item: object = {}) => w.call(human(OWNER), `session_containers.${kind}`, { machine_id, session_id: SES, ...item }, false);
  const move = (to_machine_id: Id<"mch"> = MCH2) => change("resume", MCH, { to_machine_id });
  const claim = async () => {
    const claimed = await claimSession(w.db, MCH2, { session_id: session, generation: rowOf(MCH2).generation }, iso());
    await writeAtomically(w.db, claimed?.writes ?? []);
    return claimed?.result;
  };
  const pending = () => w.table.rows("local").filter((r) => r["purge_pending"] === "1");
  const purge = (outOfTime = () => false) => purgeExpiredCarries(carries, w.db, pending() as never, w.now.ms, outOfTime);
  return { ...w, objects, store, fail, lines, carries, deps, iso, owned, rowOf, carryOf, partOf, create, keyFor, complete, upload, get, settle, change, move, claim, purge };
};
type At = ReturnType<typeof setup>;

// 2 つの分を置いた後
const uploaded = async (at: At) => {
  const created = at.iso();
  expect(await at.upload("first", created)).toEqual({ result: "recorded" });
  expect(await at.upload("rest", created)).toEqual({ result: "recorded" });
  expect(at.objects.size).toBe(2);
  return created;
};
const expectEmpty = (at: At) => {
  expect([...at.objects.keys()]).toEqual([]);
  expect(at.carryOf()).toBeUndefined();
};

describe("元の PC が置く", () => {
  it("2 つの分を置くと、大きさ・外した数・宛先・時刻だけを行に残す", async () => {
    const at = setup();
    const created = at.iso();
    expect(await at.upload("first", created)).toEqual({ result: "recorded" });
    expect(at.carryOf()).toMatchObject({ generation: 4, first_bytes: 70, rest_bytes: null, omitted: 1, recipients: [MCH2], created_at: created });
    expect(await at.upload("rest", created)).toEqual({ result: "recorded" });
    expect(at.carryOf()).toMatchObject({ first_bytes: 70, rest_bytes: 440, omitted: 2 });
    // 応答が届かずに送り直した回は、何も変えない
    const before = at.carryOf();
    expect(await at.complete(at.partOf("first", created))).toEqual({ result: "recorded" });
    expect(await at.complete(at.partOf("rest", created))).toEqual({ result: "recorded" });
    expect([at.carryOf(), at.objects.size]).toEqual([before, 2]);
  });

  it("フィーチャートグルが Off の間は送り先を渡さず、置き終えた知らせも受けない", async () => {
    const at = setup({ on: false });
    expect(await at.create(at.partOf("first", at.iso()))).toBe("feature_disabled");
    expect(await at.complete(at.partOf("first", at.iso()))).toBe("feature_disabled");
    expectEmpty(at);
  });

  it("ほかの人の PC とセッションは 404 で、何も書かない", async () => {
    const at = setup();
    const before = at.table.rows("local");
    const first = at.partOf("first", at.iso());
    expect(await at.create(first, at.owned(MEMBER_MCH, MEMBER))).toBe("not_found");
    expect(await at.complete(first, at.owned(MEMBER_MCH, MEMBER))).toBe("not_found");
    for (const recipients of [[MEMBER_MCH], [MCH2, MEMBER_MCH], [`mch_${uuid(0x77)}`], [MCH]]) {
      expect(await at.create(at.partOf("first", at.iso(), { recipients }))).toBe("not_found");
      expect(await at.complete(at.partOf("first", at.iso(), { recipients }))).toBe("not_found");
    }
    expect(at.table.rows("local")).toEqual(before);
  });

  it.each<[string, Partial<SessionContainerRow>]>([
    ["動いている", { state: "running" }],
    ["終わっていない指示がある", { state: "stopping", instruction: "stop" }],
    ["移す準備の途中", { moving_to: MCH2 }],
  ])("最初の分は、停止中で指示の無いセッションだけが置ける: %s", async (_name, row) => {
    const at = setup();
    at.session({ state: "stopped", generation: 4, ...row });
    expect(await at.create(at.partOf("first", at.iso()))).toEqual({ result: "closed" });
  });

  it("前の世代・先の時刻・期限の過ぎた時刻のコピーと、最初の分の無い後の分は置けない", async () => {
    const at = setup();
    expect(await at.create(at.partOf("first", at.iso(), { generation: 3 }))).toEqual({ result: "closed" });
    expect(await at.create(at.partOf("first", at.iso(at.now.ms + 6 * 60_000)))).toEqual({ result: "closed" });
    expect(await at.create(at.partOf("first", at.iso(at.now.ms - SESSION_CARRY_KEEP_MS)))).toEqual({ result: "closed" });
    expect(await at.create(at.partOf("rest", at.iso()))).toEqual({ result: "closed" });
  });
});

describe("移す先を選んだ再開の照らし", () => {
  it("コピーが無い・期限が切れた・前の世代のものなら carry_missing、宛先でない PC なら carry_not_for_machine で、何も書かない", async () => {
    const at = setup();
    expect(await at.move()).toEqual(refusal(409, "carry_missing"));
    await at.upload("first");
    expect(await at.move(MCH3)).toEqual(refusal(409, "carry_not_for_machine"));
    expect(at.rowOf(MCH)).not.toHaveProperty("moving_to");

    // 期限のちょうどの時刻から移せない
    const later = async (ms: number) => {
      const late = setup();
      await late.upload("first");
      late.now.ms += ms;
      late.machine(MCH2, OWNER, { containers: "ready", runtime_features: ["session_move"] });
      return late.move();
    };
    expect(await later(SESSION_CARRY_KEEP_MS - 1)).toMatchObject({ ok: true });
    expect(await later(SESSION_CARRY_KEEP_MS)).toEqual(refusal(409, "carry_missing"));

    const other = setup();
    await other.upload("first");
    other.session({ state: "stopped", generation: 5 });
    expect(await other.move()).toEqual(refusal(409, "carry_missing"));
  });
});

describe("一覧に出す、別の PC で再開できるコピー", () => {
  const listed = async (at: At, who = OWNER) => (await at.call(human(who), "session_containers.list", {}, false)) as unknown as { items: { machine_id: string; carry?: unknown }[] };
  const carryIn = async (at: At) => (await listed(at)).items.find((row) => row.machine_id === MCH)?.carry;

  it("期限・宛先・外した数を返し、期限のちょうどの時刻からと、前の停止のコピーは返さない", async () => {
    const at = setup();
    expect(await carryIn(at)).toBeUndefined();
    const created = await uploaded(at);
    expect(await carryIn(at)).toEqual({ expires_at: at.iso(Date.parse(created) + SESSION_CARRY_KEEP_MS), recipients: [MCH2], omitted: 2 });
    at.now.ms += SESSION_CARRY_KEEP_MS - 1;
    expect(await carryIn(at)).toBeDefined();
    at.now.ms += 1;
    expect(await carryIn(at)).toBeUndefined();

    const again = setup();
    await uploaded(again);
    again.session({ state: "stopped", generation: 5 });
    expect(await carryIn(again)).toBeUndefined();
  });

  it("フィーチャートグルを Off にした後は、残っているコピーも返さない", async () => {
    const at = setup();
    await uploaded(at);
    at.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 2, incarnation: INC, name: "session_move", on: false, updated_at: at.iso() }));
    expect(at.carryOf()).toBeDefined();
    expect(await carryIn(at)).toBeUndefined();
  });

  it("ほかの人には、セッションもコピーも返さない", async () => {
    const at = setup();
    await uploaded(at);
    expect((await listed(at, MEMBER)).items).toEqual([]);
  });

  it("移す準備の間は移す先を、移した後は移った先と元の PC を返す", async () => {
    const at = setup();
    await uploaded(at);
    await at.move();
    expect((await listed(at)).items).toEqual(expect.arrayContaining([expect.objectContaining({ machine_id: MCH, state: "stopped", moving_to: MCH2 }), expect.objectContaining({ machine_id: MCH2, state: "resuming", moved_from: MCH })]));
    expect(await at.claim()).toBe("granted");
    const source = (await listed(at)).items.find((row) => row.machine_id === MCH);
    expect(source).toMatchObject({ state: "moved", moved_to: MCH2 });
    expect(source).not.toHaveProperty("moving_to");
  });
});

describe("一覧に出す、移した先の行が受け取ったコピー", () => {
  const carriedIn = async (at: At, machine = MCH2) => ((await at.call(human(OWNER), "session_containers.list", {}, false)) as unknown as { items: { machine_id: string; carried?: unknown }[] }).items.find((row) => row.machine_id === machine)?.carried;

  it("後の分を足した数を返し、受け取り終えてコピーが消えた後も数を残す", async () => {
    const at = setup();
    const created = at.iso();
    await at.upload("first", created);
    await at.move();
    await at.claim();
    expect(await carriedIn(at)).toEqual({ created_at: created, omitted: 1, receiving: true });
    await at.upload("rest", created, { omitted: 2 });
    expect(await carriedIn(at)).toEqual({ created_at: created, omitted: 3, receiving: true });
    expect(await at.settle()).toEqual({ result: "settled" });
    expectEmpty(at);
    expect(await carriedIn(at)).toEqual({ created_at: created, omitted: 3, receiving: false });
    expect(await carriedIn(at, MCH)).toBeUndefined();
  });

  it("受け取り終えないままコピーの期限が過ぎたら、受け取っている途中にしない", async () => {
    const at = setup();
    await at.upload("first");
    await at.move();
    await at.claim();
    at.now.ms += SESSION_CARRY_KEEP_MS;
    expect(await carriedIn(at)).toMatchObject({ omitted: 1, receiving: false });
  });

  it("取りやめた移す先の行と、フィーチャートグルを Off にした後は返さない", async () => {
    const at = setup();
    await uploaded(at);
    await at.move();
    expect(await carriedIn(at)).toBeDefined();
    at.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 2, incarnation: INC, name: "session_move", on: false, updated_at: at.iso() }));
    // トグルの値を覚えておく長さを過ぎてから読む
    at.now.ms += 5 * 60_000;
    expect(await carriedIn(at)).toBeUndefined();
    await at.change("stop", MCH);
    expect(at.rowOf(MCH2)).not.toHaveProperty("carried");
  });
});

describe("所有PC の、コピーの切り替え", () => {
  const machineOf = (at: At) => at.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as ReturnType<At["owned"]> & Pick<MachineRow, "session_carry">;
  const turn = (at: At, enabled: boolean, machine_id: string = MCH, who = OWNER) => at.call(human(who), "machine_session_carry.update", { machine_id, enabled }, false);
  const shown = async (at: At) => ((await at.call(human(OWNER), "session_containers.list", {}, false)) as unknown as { items: { carry?: unknown }[] }).items.map((row) => row.carry);

  it("切ると、置いてあるその PC の全部のコピーを行ごと消し、ほかの PC のコピーは残す", async () => {
    const at = setup();
    const created = await uploaded(at);
    const second = `ses_${uuid(0x78)}`;
    const stored = at.carryOf()!;
    const other = { ...stored, machine_id: MCH2 };
    at.table.seed("local", writeRow(sessionCarryCodec, { ...stored, session_id: second as Id<"ses"> }));
    at.table.seed("local", writeRow(sessionCarryCodec, other));
    at.objects.set(`${MCH}/${second}/4-${Date.parse(created)}/first`, 70);
    const kept = `${MCH2}/${SES}/4-${Date.parse(created)}/first`;
    at.objects.set(kept, 70);
    expect(await turn(at, false)).toEqual({ ok: true, item: { machine_id: MCH, enabled: false } });
    expect(machineOf(at).session_carry).toBe(false);
    expect([...at.objects.keys()]).toEqual([kept]);
    expect(at.table.rows("local").filter((row) => String(row["sk"]).startsWith("CARRY#")).map((row) => row["machine_id"])).toEqual([MCH2]);
    expect(await shown(at)).toEqual([undefined]);
    expect(await at.move()).toEqual(refusal(409, "carry_missing"));
  });

  it("切った後は送り先を渡さず、送っている途中だった分も受けずに消す。入れ直すと、また置ける", async () => {
    const at = setup();
    const created = at.iso();
    await at.upload("first", created);
    const rest = at.partOf("rest", created);
    const key = await at.keyFor(rest);
    await turn(at, false);
    at.objects.set(key, 440);
    expect(await at.complete(rest, machineOf(at))).toEqual({ result: "closed" });
    expectEmpty(at);
    at.now.ms += 1_000;
    const again = at.partOf("first", at.iso());
    expect(await at.create(again, machineOf(at))).toEqual({ result: "closed" });
    expect(await turn(at, true)).toEqual({ ok: true, item: { machine_id: MCH, enabled: true } });
    expect(await at.create(again, machineOf(at))).toMatchObject({ result: "ready" });
  });

  it("ほかの人の PC は 404、フィーチャートグルが Off の間は feature_disabled で、何も書かない", async () => {
    const at = setup();
    await uploaded(at);
    expect(await turn(at, false, MCH, MEMBER)).toEqual(refusal(404, "not_found"));
    const off = setup({ on: false });
    expect(await turn(off, false)).toEqual(refusal(404, "feature_disabled"));
    expect([machineOf(at).session_carry, machineOf(off).session_carry]).toEqual([undefined, undefined]);
    expect(at.objects.size).toBe(2);
  });

  it("置き場から消しそこねても切り替えは通り、行は残さない", async () => {
    const at = setup();
    await uploaded(at);
    at.fail.remove = true;
    expect(await turn(at, false)).toMatchObject({ ok: true });
    expect(at.carryOf()).toBeUndefined();
    expect(at.lines).toEqual(["再開用のコピーを置き場から消せない"]);
  });
});

describe("受け取り終えた印", () => {
  // 一覧に出る印。元の PC・移した先の順
  const marks = async (at: At) => {
    const { items } = (await at.call(human(OWNER), "session_containers.list", {}, false)) as unknown as { items: { machine_id: string; carry_settled?: boolean }[] };
    return [MCH, MCH2].map((machine) => items.find((row) => row.machine_id === machine)?.carry_settled);
  };

  it("後の分まで受け取り終えたときに、元の PC の行にだけ残して一覧に出し、それまでは元の PC の分の削除を断る", async () => {
    const at = setup();
    await uploaded(at);
    await at.move();
    expect(await marks(at)).toEqual([undefined, undefined]);
    await at.claim();
    expect(await marks(at)).toEqual([false, undefined]);
    expect(await at.change("delete", MCH)).toEqual(refusal(409, "state_mismatch"));
    expect(at.rowOf(MCH)).toMatchObject({ state: "moved", carry_settled: false });
    await at.settle();
    expect(at.rowOf(MCH)).toMatchObject({ state: "moved", carry_settled: true });
    expect(await marks(at)).toEqual([true, undefined]);
    expect(at.rowOf(MCH2)).not.toHaveProperty("carry_settled");
    // 送り直しは、何も変えない
    const before = at.rowOf(MCH);
    expect(await at.settle()).toEqual({ result: "settled" });
    expect(at.rowOf(MCH)).toEqual(before);
    expect(await at.change("delete", MCH)).toMatchObject({ ok: true, item: { state: "deleting" } });
    expect(await marks(at)).toEqual([true, undefined]);
    expect(at.rowOf(MCH2)).toMatchObject({ state: "resuming" });
  });

  it("取りやめた移す先の行は、前に移した先が動いていても、印を持たずに削除できる", async () => {
    const at = setup();
    await uploaded(at);
    await at.move();
    await at.change("stop", MCH);
    expect(await marks(at)).toEqual([undefined, undefined]);
    expect(await at.change("delete", MCH2)).toMatchObject({ ok: true, item: { state: "deleting" } });
    // MCH から移ってきた行を MCH へ戻しかけて取りやめると、MCH の行が移動済みに戻る
    const back = setup();
    back.session({ machine_id: MCH, state: "moved", generation: 9, moved_to: MCH2 });
    back.session({ machine_id: MCH2, state: "stopped", generation: 8, moved_from: MCH });
    expect(await back.change("delete", MCH)).toMatchObject({ ok: true, item: { state: "deleting" } });
  });

  it("移した先の行がもう無ければ、受け取り終えていなくても元の PC の分を削除できる", async () => {
    const at = setup();
    at.session({ state: "moved", moved_to: MCH2, carry_settled: false });
    expect(await marks(at)).toEqual([true, undefined]);
    expect(await at.change("delete", MCH)).toMatchObject({ ok: true, item: { state: "deleting" } });
  });

  it("フィーチャートグルが Off の間は、一覧に印を出さない", async () => {
    const at = setup({ on: false });
    at.session({ state: "moved", moved_to: MCH2, carry_settled: true });
    expect(await marks(at)).toEqual([undefined, undefined]);
  });

  it("後の分が届いていない間と、起こしてよいと確かめる前は残さない", async () => {
    const at = setup();
    await at.upload("first");
    await at.move();
    await at.settle();
    await at.claim();
    expect(await at.settle()).toEqual({ result: "closed" });
    expect(at.rowOf(MCH)).toMatchObject({ carry_settled: false });
  });
});

describe("移す先の PC が受け取る", () => {
  it("最初の分は起こす前から、後の分は届いてから受け取れる。移した後も、元の PC は後の分を置ける", async () => {
    const at = setup();
    const created = at.iso();
    await at.upload("first", created);
    await at.move();
    expect(await at.get("first")).toMatchObject({ result: "ready", bytes: 70, machine_id: MCH, generation: 4, created_at: created, url: expect.stringContaining(`${MCH}/${SES}/`), expires_at: at.iso(at.now.ms + 600_000) });
    expect(await at.get("rest")).toEqual({ result: "waiting" });
    // 後の分が届くまで、受け取り終えたことにしない
    expect(await at.settle()).toEqual({ result: "closed" });
    expect(await at.claim()).toBe("granted");
    expect(at.rowOf(MCH)).toMatchObject({ state: "moved" });
    expect(await at.upload("rest", created)).toEqual({ result: "recorded" });
    expect(await at.get("rest")).toMatchObject({ result: "ready", bytes: 440 });
  });

  it("ほかの人の PC と、行の無い PC は 404。移す先でない PC・前の世代・取りやめた後・期限の過ぎた後は closed", async () => {
    const at = setup();
    await uploaded(at);
    for (const machine of [at.owned(MEMBER_MCH, MEMBER), at.owned(MCH3)]) {
      expect(await at.get("first", machine)).toBe("not_found");
      expect(await at.settle(machine)).toBe("not_found");
    }
    expect(await at.get("first", at.owned(MCH), 4)).toEqual({ result: "closed" });
    expect(await at.settle(at.owned(MCH), 4)).toEqual({ result: "closed" });
    await at.move();
    expect(await at.get("first", at.owned(MCH2), 4)).toEqual({ result: "closed" });
    at.now.ms += SESSION_CARRY_KEEP_MS;
    expect(await at.get("first")).toEqual({ result: "closed" });
    at.now.ms -= SESSION_CARRY_KEEP_MS;
    await at.change("stop", MCH);
    expect(await at.get("first")).toEqual({ result: "closed" });
    expect(await at.settle()).toEqual({ result: "closed" });
    // 取りやめても、もう一度移せるようにコピーは残す
    expect(at.objects.size).toBe(2);
  });
});

describe("置き場と消える時の表", () => {
  it("移した先が後の分まで受け取り終えたら、全部を消す。送り直しにも settled を返す", async () => {
    const at = setup();
    await uploaded(at);
    await at.move();
    await at.claim();
    expect(await at.settle()).toEqual({ result: "settled" });
    expectEmpty(at);
    expect(await at.settle()).toEqual({ result: "settled" });
  });

  it("起こしてよいと確かめる前は、受け取り終えた知らせを受けずに残す。取りやめた後も、もう一度移せる", async () => {
    const at = setup();
    await uploaded(at);
    await at.move();
    expect(await at.settle()).toEqual({ result: "closed" });
    expect(at.objects.size).toBe(2);
    await at.change("stop", MCH);
    expect(await at.move()).toMatchObject({ ok: true });
  });

  it("元の PC で再開したら、全部を消す", async () => {
    const at = setup();
    await uploaded(at);
    expect(await at.change("resume", MCH)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expectEmpty(at);
  });

  it("送っている途中に元の PC で再開したら、置き終えた知らせを受けたときに消す", async () => {
    const at = setup();
    const created = at.iso();
    await at.upload("first", created);
    const rest = at.partOf("rest", created);
    const key = await at.keyFor(rest);
    await at.change("resume", MCH);
    at.objects.set(key, 440);
    expect(await at.complete(rest)).toEqual({ result: "closed" });
    expectEmpty(at);
  });

  it("元の PC でコンテナが動いたとき・満杯の後の再開・休ませた PC を戻したときも、全部を消す", async () => {
    const ran = setup();
    await uploaded(ran);
    await containersHeartbeat(ran.db, { machineId: MCH, userId: OWNER }, [{ session_id: session, state: "running" }], ran.now.ms, undefined, ran.carries);
    expect(ran.rowOf(MCH)).toMatchObject({ state: "running" });
    expectEmpty(ran);

    const fell = setup();
    fell.session({ state: "stopped", generation: 4, fell_at: fell.iso() });
    await uploaded(fell);
    expect(await sessionsResume(fell.deps, { db: fell.db, clock: fell.clock }, { machineId: MCH, userId: OWNER }, [SES])).toEqual({ settled: [SES], started: true });
    expectEmpty(fell);

    const rested = setup();
    await uploaded(rested);
    const machine = rested.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
    expect(await restedResumes(rested.db, machine, { sessions: [session] }, rested.now.ms, rested.carries)).toBe(true);
    expectEmpty(rested);
  });

  it("もう一度停止したら、新しい方を置き終えてから前のコピーを消す", async () => {
    const at = setup();
    await uploaded(at);
    const before = [...at.objects.keys()];
    at.session({ state: "stopped", generation: 6 });
    at.now.ms += 1_000;
    const next = at.partOf("first", at.iso());
    const key = await at.keyFor(next);
    at.objects.set(key, 70);
    expect([...at.objects.keys()]).toEqual([...before, key]);
    expect(await at.complete(next)).toEqual({ result: "recorded" });
    expect([...at.objects.keys()]).toEqual([key]);
    expect(at.carryOf()).toMatchObject({ generation: 6, rest_bytes: null });
  });

  it("セッションを削除したら、全部を消す。移した先で削除したら、受け取り終えていない元の PC のコピーも消す", async () => {
    const at = setup();
    await uploaded(at);
    expect(await at.change("delete", MCH)).toMatchObject({ ok: true, item: { state: "deleting" } });
    expectEmpty(at);

    const target = setup();
    await uploaded(target);
    await target.move();
    await target.claim();
    expect(await target.change("delete", MCH2)).toMatchObject({ ok: true });
    expectEmpty(target);
  });

  it("PC の登録を解除したら、その PC の全部を消す。ほかの PC のコピーは残す", async () => {
    const at = setup();
    await uploaded(at);
    const other = `${MCH2}/${SES}/1-1/first`;
    at.objects.set(other, 1);
    await removeMachineCarries(at.store, at.db, MCH);
    expect([...at.objects.keys()]).toEqual([other]);
  });

  it("72 時間たったら、定期ジョブが全部を消す。期限の前と、残り時間が足りない回は消さない", async () => {
    const at = setup();
    await uploaded(at);
    at.now.ms += SESSION_CARRY_KEEP_MS - 1;
    await at.purge();
    expect(at.objects.size).toBe(2);
    at.now.ms += 1;
    await at.purge(() => true);
    expect(at.objects.size).toBe(2);
    await at.purge();
    expectEmpty(at);
  });

  it("定期ジョブが置き場から消せない回は行を残し、次の回が続ける", async () => {
    const at = setup();
    await uploaded(at);
    at.now.ms += SESSION_CARRY_KEEP_MS;
    at.fail.remove = true;
    await at.purge();
    expect(at.carryOf()).toBeDefined();
    expect(at.lines).toEqual(["期限の過ぎた再開用のコピーを消せない"]);
    at.fail.remove = false;
    await at.purge();
    expectEmpty(at);
  });

  it("行の TTL は期限の 1 日後で、定期ジョブより先に行が消えない", () => {
    expect(sessionCarryExpireAt({ created_at: "2026-12-01T00:00:00.000Z" })).toBe(Date.parse("2026-12-05T00:00:00.000Z") / 1000);
  });

  it("置き場から消しそこねても、再開は通る", async () => {
    const at = setup();
    await uploaded(at);
    at.fail.remove = true;
    expect(await at.change("resume", MCH)).toMatchObject({ ok: true });
    expect(at.carryOf()).toBeUndefined();
    expect(at.lines).toEqual(["再開用のコピーを置き場から消せない"]);
  });
});

describe("並んだ書き込み", () => {
  it("置き終えた知らせを、並んだ再開より後に確定させない", async () => {
    const at = setup();
    const answered = await completeCarry(at.deps, at.db, at.owned(MCH), at.partOf("first", at.iso()), at.now.ms);
    expect(await at.change("resume", MCH)).toMatchObject({ ok: true });
    expect(await writeAtomically(at.db, "writes" in answered ? answered.writes : [])).toMatchObject({ ok: false });
    expect(at.carryOf()).toBeUndefined();
  });
});

describe("createCarryStore", () => {
  const store = createCarryStore(new S3Client({ region: "us-west-2", credentials: { accessKeyId: "acme-key", secretAccessKey: "acme-secret" } }), "amzn-s3-demo-bucket");

  it("送り先は、期限 10 分で、ちょうど同じ大きさの 1 つのキーだけを受ける", async () => {
    const { url, fields } = await store.uploadTarget("a/b", 70);
    expect(url).toMatch(/^https:\/\/.*amzn-s3-demo-bucket/);
    const policy = JSON.parse(Buffer.from(fields["Policy"] ?? "", "base64").toString("utf8")) as { expiration: string; conditions: unknown[] };
    expect(policy.conditions).toEqual(expect.arrayContaining([["content-length-range", 70, 70], { key: "a/b" }, { bucket: "amzn-s3-demo-bucket" }]));
    const left = Date.parse(policy.expiration) - Date.now();
    expect(left).toBeGreaterThan(590_000);
    expect(left).toBeLessThanOrEqual(600_000);
  });

  it("受け取り先は、期限 10 分の署名した URL", async () => {
    expect(new URL(await store.downloadUrl("a/b")).searchParams.get("X-Amz-Expires")).toBe("600");
  });
});

describe("マシンの経路 session_carries", () => {
  it("4 つの経路で置いて受け取って消し、署名した URL をログと操作の記録に出さない", async () => {
    const { objects, store } = fakeCarryStore();
    const lines: string[] = [];
    const log = { info: () => {}, warn: () => {}, error: () => {} } as never;
    const e = await newEnv({ local: { carries: { store, log }, flags: { isOn: async () => true } }, logSink: (line) => lines.push(line) });
    const at = new Date(NOW).toISOString();
    e.table.seed("local", writeRow(machineCodec, machineRowOf(e.key, e.secret, { machine_id: MCH3, state: "online" })));
    const registered = await register(e);
    let nonce = registered.nonce;
    const container = (over: Partial<SessionContainerRow>) => e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: session, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "stopped", step: null, problem: null, unsaved: null, generation: 5, instruction: null, confirmed: null, created_at: at, updated_at: at, ...over }));
    const post = async (name: string, body: object) => {
      const response = await send(e, { path: `/v1/machine/session_carries/${name}`, body: { session_id: SES, generation: 5, ...body }, token: registered.token, nonce });
      nonce = response.headers["DPoP-Nonce"] ?? nonce;
      return response;
    };
    const first = { part: "first", created_at: at, bytes: 70, omitted: 0, recipients: [MCH3] };
    expect((await post("create", first)).statusCode).toBe(404);
    container({});
    expect(sessionCarryCreateResponse.parse(bodyOf(await post("create", first)))).toMatchObject({ result: "ready", url: "https://carry.example.com/" });
    expect(sessionCarryCompleteResponse.parse(bodyOf(await post("complete", first))).result).toBe("recorded");
    expect((await post("create", { ...first, bytes: 0 })).statusCode).toBe(400);

    // 同じマシンを移す先に見立てる
    container({ moved_from: MCH3, state: "running" });
    container({ machine_id: MCH3, state: "moved", moved_to: ENDPOINT_MCH });
    e.table.seed("local", writeRow(sessionCarryCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH3, session_id: session, generation: 4, first_bytes: 70, rest_bytes: 440, omitted: 0, recipients: [ENDPOINT_MCH], created_at: at, purge_pending: "1", expire_at: sessionCarryExpireAt({ created_at: at }) }));
    objects.set(`${MCH3}/${SES}/4-${NOW}/rest`, 440);
    expect(sessionCarryGetResponse.parse(bodyOf(await post("get", { part: "rest" })))).toMatchObject({ result: "ready", machine_id: MCH3, bytes: 440 });
    expect(sessionCarrySettleResponse.parse(bodyOf(await post("settle", {}))).result).toBe("settled");
    expect(objects.size).toBe(0);
    expect(e.table.row("local", { pk: `MACHINE#${MCH3}`, sk: `CARRY#${SES}` })).toBeUndefined();

    const audits = e.table.rows("audit").filter((r) => String(r["operation"]).startsWith("machine.session_carries."));
    // 成功した 4 つと、断った 2 つ（行の無いセッション・本文の形の違い）
    const summary = audits.map((r) => `${String(r["operation"]).split(".").at(-1)} ${(r["result"] as { status: number }).status}`);
    expect(summary.sort()).toEqual(["complete 200", "create 200", "create 400", "create 404", "get 200", "settle 200"]);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify([lines, audits])).not.toMatch(/carry\.example\.com|signed-/);
  });
});

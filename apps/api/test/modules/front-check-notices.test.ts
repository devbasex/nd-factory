import { countFront, FRONT_TARGETS } from "@nd-factory/contracts/front-check";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { FrontCandidate } from "@nd-factory/contracts/rows/local/front-watches";
import type { NoticeRow } from "@nd-factory/contracts/rows/notices";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import { frontWatchWrite } from "@nd-factory/core/front-watch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { noticeMismatches, noticeSilentFronts } from "../../src/modules/machines/front-check-notices.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { meterOf } from "./read-units-harness.ts";
import { pcOf } from "./short-heartbeat-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, SES, T0, uuid, world } from "./world.ts";

// 持ち主への知らせ（docs/nd-factory/detail/decisions.md の「持ち主への知らせ」）。PC のハートビートを本物の要求で送り、定期ジョブの 1 回を、時計を進めて動かす

const MINUTE = 60_000;
const WATCH = { pk: `MACHINE#${MCH}`, sk: "FRONTCHECK" };
const MARK = { pk: `MACHINE#${MCH}`, sk: "MARK" };
const DIGEST = "a".repeat(64);
const isoOf = (ms: number) => new Date(ms).toISOString();

/** 待っている依頼を持つ PC。hasWatch が偽なら、待っているものが無い。isOn が null なら、トグルの値をどの段でも決めない */
async function pc({ isOn = true, hasWatch = true, features = ["front_check"] }: { readonly isOn?: boolean | null; readonly hasWatch?: boolean; readonly features?: readonly string[] } = {}) {
  const w = world({ notices: { send: async () => "sent", secrets: { put: async () => {}, remove: async () => {} } } as never });
  w.session();
  const waiting = hasWatch ? [{ container_id: SES, repository: "acme/Web", digests: [DIGEST] }] : [];
  const at = await pcOf(w, { features, report: { containers: { state: "ready", sessions: [{ session_id: SES, state: "running" }] }, approvals_waiting: waiting, front_unsettled: { inputs: [], answers: [] } } });
  const setFlag = (on: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "front_check", on, updated_at: isoOf(w.now.ms) } as never));
  if (isOn !== null) setFlag(isOn);
  if (hasWatch) await w.db.transactWrite([frontWatchWrite({ machine_id: MCH, user_id: OWNER })]);
  const lines: string[] = [];
  const log = createLogger({ request_id: "scheduled", fn: "test", endpoint: "scheduled" }, (line) => void lines.push(line));
  /** 定期ジョブの 1 回 */
  const sweep = async () => {
    const watched = w.table.rows("local").filter((row) => row["purge_pending"] !== undefined && row["sk"] === "FRONTCHECK");
    await noticeSilentFronts({ db: w.db, clock: w.clock, log, flags: featureFlagsOf(w.db, w.clock, log) }, watched, () => false);
  };
  /** 10 分ごとに、minutes 分だけ動かす */
  const sweepFor = async (minutes: number) => {
    for (let passed = 0; passed < minutes; passed += 10) {
      w.now.ms += 10 * MINUTE;
      await sweep();
    }
  };
  const notices = () => w.table.rows("notices").filter(({ kind }) => kind === "front") as unknown as NoticeRow[];
  const errors = () => lines.filter((line) => String((JSON.parse(line) as { level: string }).level).toLowerCase() === "error");
  const shown = async () => (await w.read(human(OWNER), "session_containers.list", {})).items.find((row) => row["session_id"] === SES)?.["front_notices"];
  const edit = (key: { readonly pk: string; readonly sk: string }, over: object) => w.table.seed("local", { ...w.table.row("local", key), ...over } as never);
  const editMachine = (over: object) => edit({ pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }, over);
  return { ...at, w, setFlag, sweep, sweepFor, notices, errors, shown, edit, editMachine };
}

const candidateOf = (over: Partial<FrontCandidate> = {}): FrontCandidate => ({ target: "request", ref: DIGEST, session_id: SES, reason: "settled", first_seen_at: isoOf(0), counted_at: isoOf(0), reason_ms: 0, total_ms: 0, over_rounds: 2, fixes: 0, ...over });
const MACHINE = { user_id: OWNER, machine_id: MCH, name: "作業機" };
const itemsOf = (writes: readonly TransactItem[]) => writes.map(({ item }) => item as unknown as NoticeRow);

describe("つながらない PC", () => {
  it("60 分を超えると、持ち主に 1 回だけ知らせ、つながらない間は増やさない", async () => {
    const at = await pc();
    // 最後のハートビートの時刻は 10 秒に 1 回だけ進むので、進む回で切る
    await at.beat({}, 10_000);
    at.w.now.ms += 60 * MINUTE;
    await at.sweep();
    expect(at.notices()).toEqual([]);
    at.w.now.ms += 1;
    await at.sweep();
    expect(at.notices()).toMatchObject([{ user_id: OWNER, target_id: MCH, front: { kinds: ["offline"] } }]);
    await at.sweepFor(180);
    expect(at.notices()).toHaveLength(1);
    expect(at.errors()).toEqual([]);
  });

  it("つながり直すと欄から消え、また 60 分を超えてつながらなければ、もう 1 回知らせる", async () => {
    const at = await pc();
    await at.beat();
    await at.sweepFor(70);
    expect(await at.shown()).toMatchObject([{ kind: "offline" }]);
    const before = at.mark()["containers"];
    await at.beat({}, MINUTE);
    expect(await at.shown()).toBeUndefined();
    // 開いているフロントが、欄の消えた一覧を読み直せる
    expect(at.mark()["containers"]).not.toBe(before);
    expect(at.w.table.row("local", WATCH)).not.toHaveProperty("offline_noticed");
    await at.sweep();
    expect(at.notices()).toHaveLength(1);
    await at.sweepFor(70);
    expect(at.notices()).toHaveLength(2);
  });

  it("待っている依頼も食い違いも無い PC では知らせない", async () => {
    const at = await pc({ hasWatch: false });
    await at.beat();
    await at.sweepFor(70);
    expect(at.notices()).toEqual([]);
  });

  it.each([
    ["休ませる操作を受けた", { stop_wanted: { order: { kind: "rest", order_id: uuid(7), force: false }, at: isoOf(0) } }],
    ["nd ランタイムを止めると知らせてきた", { offline_reason: "user_stopped" }],
  ])("持ち主が休ませている PC（%s）では知らせない", async (_name, over) => {
    const at = await pc();
    await at.beat();
    at.editMachine(over);
    await at.sweepFor(70);
    expect(at.notices()).toEqual([]);
    expect(at.errors()).toEqual([]);
  });

  it("スリープすると知らせてきた PC では、依頼が止まったままなので知らせる", async () => {
    const at = await pc();
    await at.beat({ offline_reason: "sleep" });
    await at.sweepFor(70);
    expect(at.notices()).toHaveLength(1);
  });

  it("運用のトグルが Off の間は知らせず、セッションの欄にも出さない", async () => {
    const at = await pc({ isOn: false });
    await at.beat();
    await at.sweepFor(70);
    expect(at.notices()).toEqual([]);
    at.setFlag(true);
    await at.sweepFor(10);
    expect(await at.shown()).toBeDefined();
    at.setFlag(false);
    at.w.now.ms += MINUTE;
    expect(await at.shown()).toBeUndefined();
  });
});

describe("連絡はあるのに照らせていない PC", () => {
  const sweptAfter = async (minutes: number, { isOn = true, machine = {} }: { readonly isOn?: boolean; readonly machine?: object } = {}) => {
    const at = await pc({ isOn });
    await at.beat();
    at.editMachine({ created_at: isoOf(at.w.now.ms - 120 * MINUTE), ...machine });
    at.edit(MARK, { front_checked_at: isoOf(at.w.now.ms - minutes * MINUTE) });
    await at.sweep();
    return at;
  };

  it("30 分を超えると運用のログに誤りを残し、持ち主には知らせない", async () => {
    const at = await sweptAfter(31);
    expect(at.errors()).toHaveLength(1);
    expect(at.errors()[0]).toContain("30 分照らせていない");
    expect(at.notices()).toEqual([]);
  });

  it("30 分以内のときと、トグルが Off のときは、誤りを残さない", async () => {
    expect((await sweptAfter(30)).errors()).toEqual([]);
    expect((await sweptAfter(31, { isOn: false })).errors()).toEqual([]);
  });

  it("つながり直したばかりなら、つながってから数える", async () => {
    const disconnections = [{ from: isoOf(0), to: isoOf(Date.parse("2999-01-01T00:00:00.000Z")) }];
    expect((await sweptAfter(90, { machine: { disconnections } })).errors()).toEqual([]);
  });
});

describe("直らない食い違い", () => {
  const AT = T0;
  it("同じ回の同じ PC の分は、1 通にまとめる", () => {
    const due = [candidateOf(), candidateOf({ ref: "b".repeat(64) }), candidateOf({ target: "talk", ref: `inp_${uuid(1)}`, session_id: `ses_${uuid(0x52)}` })];
    const { candidates, writes } = noticeMismatches(MACHINE, due, AT + MINUTE);
    expect(itemsOf(writes)).toMatchObject([{ user_id: OWNER, target_id: MCH, front: { machine_name: "作業機", kinds: ["request", "talk"] } }]);
    expect(candidates.map(({ noticed_at }) => noticed_at)).toEqual([isoOf(AT + MINUTE), isoOf(AT + MINUTE), isoOf(AT + MINUTE)]);
  });

  it("続いている間は知らせをくり返さず、直って再び起きると、また知らせる", () => {
    const target = FRONT_TARGETS.request;
    const seen = { ref: DIGEST, session_id: SES, reason: "settled" } as const;
    const first = noticeMismatches(MACHINE, [candidateOf()], AT);
    const next = countFront(target, first.candidates[0]!, seen, AT + 5 * MINUTE);
    expect(noticeMismatches(MACHINE, [next], AT + 5 * MINUTE).writes).toEqual([]);
    // 一致すると候補が消えるので、次は初めて見たものとして数える
    const again = countFront(target, countFront(target, null, seen, AT + 20 * MINUTE), seen, AT + 25 * MINUTE);
    expect(noticeMismatches(MACHINE, [again], AT + 25 * MINUTE).writes).toHaveLength(1);
  });
});

describe("古い nd ランタイム", () => {
  const HOUR = 60 * MINUTE;
  const UPDATED = { features: "secret_check,front_check" };
  /** 用の無い、front_check を知らせない PC。登録の直後は短い道で返るので、全部を読む 1 分後の 1 回から数える */
  const outdatedPc = async (isOn: boolean | null = true) => {
    const at = await pc({ hasWatch: false, features: [], isOn });
    await at.beat({}, MINUTE);
    return at;
  };

  it("24 時間より前には知らせず、続くと持ち主に 1 回だけ知らせ、セッションの欄にも出す", async () => {
    const at = await outdatedPc();
    await at.beat({}, 24 * HOUR - 1);
    expect([at.notices(), await at.shown()]).toEqual([[], undefined]);
    await at.beat({}, 5 * MINUTE);
    expect(at.notices()).toMatchObject([{ user_id: OWNER, target_id: MCH, front: { kinds: ["outdated"] } }]);
    expect(await at.shown()).toEqual([{ kind: "outdated", noticed_at: isoOf(at.w.now.ms) }]);
    for (let n = 0; n < 72; n += 1) await at.beat({}, HOUR);
    expect(at.notices()).toHaveLength(1);
  });

  it("更新すると欄から消える。また古い版に戻れば、初めから数える", async () => {
    const at = await outdatedPc();
    await at.beat({}, 24 * HOUR);
    await at.beat({}, 5 * MINUTE, UPDATED);
    expect([await at.shown(), at.w.table.row("local", WATCH)]).toEqual([undefined, undefined]);
    await at.beat({}, 25 * HOUR, UPDATED);
    await at.beat({}, 5 * MINUTE);
    await at.beat({}, 23 * HOUR);
    expect(at.notices()).toHaveLength(1);
    await at.beat({}, HOUR);
    expect(at.notices()).toHaveLength(2);
  });

  it("送信の一時停止の間も知らせる", async () => {
    const at = await outdatedPc();
    await at.beat({ paused: true, containers: undefined, approvals_waiting: undefined, front_unsettled: undefined }, 24 * HOUR);
    expect(at.notices()).toMatchObject([{ front: { kinds: ["outdated"] } }]);
  });

  it("運用のトグルが Off の間は、知らせず、欄にも出さない", async () => {
    const off = await outdatedPc(false);
    for (let n = 0; n < 50; n += 1) await off.beat({}, HOUR);
    expect(off.notices()).toEqual([]);

    const noticed = await outdatedPc();
    await noticed.beat({}, 24 * HOUR);
    noticed.setFlag(false);
    noticed.w.now.ms += 5 * MINUTE;
    expect(await noticed.shown()).toBeUndefined();
  });

  it("運用のトグルの値をどの段でも決めていなければ、On として知らせる", async () => {
    const at = await outdatedPc(null);
    await at.beat({}, 24 * HOUR);
    expect(at.notices()).toHaveLength(1);
    expect(await at.shown()).toMatchObject([{ kind: "outdated" }]);
  });

  it("同じ回に知らせる食い違いがあれば、1 通にまとめる", () => {
    expect(itemsOf(noticeMismatches(MACHINE, [candidateOf()], T0, true).writes)).toMatchObject([{ front: { kinds: ["outdated", "request"] } }]);
  });
});

describe("読める人", () => {
  const READS = ["session_containers.list", "notices.list", "machines.list", "approvals.list", "waiting_counts.get"];
  const noticedPc = async () => {
    const at = await pc();
    await at.beat();
    const noticed_at = isoOf(at.w.now.ms);
    const notice = async () => {
      at.edit(WATCH, { candidates: [candidateOf({ noticed_at }), candidateOf({ target: "session_state", ref: "state", noticed_at })] });
      await at.w.db.transactWrite([...noticeMismatches(MACHINE, [candidateOf()], at.w.now.ms).writes]);
    };
    return { at, notice };
  };

  it("PC の持ち主のログインには、セッションの欄の行を返す。名前を知らない対象も捨てない", async () => {
    const { at, notice } = await noticedPc();
    await notice();
    expect(await at.shown()).toMatchObject([{ kind: "request" }, { kind: "other" }]);
  });

  it.each([["ほかの人", human(MEMBER)], ["持ち主の委任の AI", delegation(OWNER)]])("%sが読む返しは、食い違いを知らせても変わらない", async (_name, who) => {
    const { at, notice } = await noticedPc();
    const readAll = () => Promise.all(READS.map((operation) => at.w.read(who, operation, {})));
    const before = await readAll();
    // 断られた返しどうしを比べて通ることが無いようにする
    expect(before.map(({ ok }) => ok)).toEqual(READS.map(() => true));
    await notice();
    expect(at.notices()).toHaveLength(1);
    expect(await readAll()).toEqual(before);
    expect(await at.w.call(who, "notices.mark_read", { notice_id: at.notices()[0]!.notice_id }, false)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("nd ランタイムの更新の知らせを読める人", () => {
  const READS = ["session_containers.list", "notices.list", "machines.list", "approvals.list", "waiting_counts.get"];

  it.each([["ほかの人", human(MEMBER)], ["持ち主の委任の AI", delegation(OWNER)]])("%sが読む返しは、知らせても変わらない", async (_name, who) => {
    const at = await pc({ hasWatch: false, features: [] });
    await at.beat({}, MINUTE);
    await at.beat({}, 24 * 60 * MINUTE);
    expect(at.notices()).toMatchObject([{ front: { kinds: ["outdated"] } }]);
    expect(await at.shown()).toMatchObject([{ kind: "outdated" }]);
    const readAll = () => Promise.all(READS.map((operation) => at.w.read(who, operation, {})));
    const noticed = await readAll();
    expect(noticed.map(({ ok }) => ok)).toEqual(READS.map(() => true));
    expect(await at.w.call(who, "notices.mark_read", { notice_id: at.notices()[0]!.notice_id }, false)).toMatchObject({ ok: false, status: 404 });
    // 知らせた印も通知も無いときの返しと同じ
    at.edit(WATCH, { outdated: undefined });
    for (const { pk, sk } of at.w.table.rows("notices")) await at.w.db.transactWrite([{ table: "notices", op: "delete", key: { pk: String(pk), sk: String(sk) }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
    expect(at.notices()).toEqual([]);
    expect(await readAll()).toEqual(noticed);
  });
});

describe("定期ジョブの読み取り", () => {
  const LIMIT = 30;
  // 見張りの行を索引で引く 1 回は、結果整合の 0.5 単位
  const INDEX_UNITS = 0.5;
  const ROUNDS = 6;

  // 超えたら上限を上げず、読む行を減らす
  it.each([
    ["つながっている", { beats: true }],
    ["知らせる回を含む", { before: 50, notices: 1 }],
    ["知らせた後", { before: 70, notices: 1 }],
    ["休ませている", { before: 60, machine: { offline_reason: "user_stopped" } }],
    ["トグルが Off", { before: 60, isOn: false }],
  ] as const)("待っている依頼がある PC 1 台で、1 時間に 30 単位を超えない（%s）", async (_name, given) => {
    const { beats = false, before = 0, notices = 0, machine = {}, isOn = true } = given as { beats?: boolean; before?: number; notices?: number; machine?: object; isOn?: boolean };
    const at = await pc({ isOn });
    await at.beat();
    at.editMachine(machine);
    await at.sweepFor(before);
    const meter = meterOf(at.w.db);
    let units = ROUNDS * INDEX_UNITS;
    for (let round = 0; round < ROUNDS; round += 1) {
      if (beats) for (let minute = 0; minute < 10; minute += 1) await at.beat({}, MINUTE);
      else at.w.now.ms += 10 * MINUTE;
      const held = meter.units;
      await at.sweep();
      units += meter.units - held;
    }
    // 依頼の行の無い食い違いは、ハートビートの段が別に知らせる
    expect(at.notices().filter(({ front }) => front?.kinds.includes("offline"))).toHaveLength(notices);
    expect(units).toBeGreaterThan(ROUNDS * INDEX_UNITS);
    expect(units).toBeLessThanOrEqual(LIMIT);
  });
});

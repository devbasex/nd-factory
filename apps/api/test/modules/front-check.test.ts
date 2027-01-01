import type { ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { answeredDigestCodec, type ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { connectionCodec, localInputCodec, type LocalInputRow, localSessionCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { frontWatchWrite } from "@nd-factory/core/front-watch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRONT_CHECK_LIMIT_MS } from "../../src/modules/machines/front-check.ts";
import { type FrontDue, frontSteps } from "../../src/modules/machines/front-check-steps.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { NOW } from "./machine-harness.ts";
import { pcOf } from "./short-heartbeat-harness.ts";
import { INC, MCH, OWNER, PRJ, SES, uuid, world } from "./world.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）。nd ランタイムのハートビートの要求を作って送り、時計を進めて確かめる

const MINUTE = 60_000;
const DIGEST = "a".repeat(64);
const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const TITLE = "決済の直しをマージする";
const PK = `MACHINE#${MCH}`;
const isoOf = (ms: number) => new Date(ms).toISOString();
const MATERIAL: ApprovalMaterial = { summary: "承認する", design_review: null, diff: null, merge: { pulls: [], head: HEAD, into: "main", deploys_checked: [], risks: [], reask: null }, unknown_fields: [], truncated: [] };
const OWN_CHECK_ONLY = { ci: "pending", waiting_on: "own" };
const PASSED = { ci: "success" };

type Rec = { readonly record_id: string } & Record<string, unknown>;
type Body = { readonly front_fixes_wanted?: readonly object[]; readonly front_records?: readonly Rec[] } & Record<string, unknown>;

/** セッションが 1 つ動いている PC。github は PR の今の値で、後から替えられる */
async function pc({ isOn = true, features = ["front_check"] }: { readonly isOn?: boolean; readonly features?: readonly string[] } = {}) {
  const w = world();
  w.session();
  const pull: { now: Record<string, unknown>; reads: number } = { now: PASSED, reads: 0 };
  const github = { pullRequest: async () => ((pull.reads += 1), { head_sha: HEAD, ...pull.now }) } as unknown as GithubApp;
  const logs: string[] = [];
  const at = await pcOf(w, { github, features, logSink: (line) => void logs.push(line), report: { containers: { state: "ready", sessions: [{ session_id: SES, state: "running" }] } } });
  at.flag("front_check", isOn);
  const waits = (...digests: string[]) => ({ approvals_waiting: [{ container_id: SES, repository: "acme/Web", digests }], ...(features.includes("front_check") ? { front_unsettled: { inputs: [] as string[], answers: [] as string[] } } : {}) });
  /** 1 分ごとに count 回送り、応答を返す。受け取った記録は、次の回に受け取ったと返す */
  let taken: string[] = [];
  const minutes = async (count: number, over: Record<string, unknown> = waits(DIGEST), doesTake = true): Promise<Body[]> => {
    const bodies: Body[] = [];
    for (let n = 0; n < count; n += 1) {
      const { status, body } = await at.beat({ ...over, ...(taken.length === 0 ? {} : { front_records_taken: taken }) }, MINUTE);
      expect(status).toBe(200);
      bodies.push(body as Body);
      taken = doesTake ? ((body as Body).front_records ?? []).map(({ record_id }) => record_id) : [];
    }
    return bodies;
  };
  /** PR を持つ承認の依頼を、サーバーが受け取る */
  const ask = async (over: Partial<ApprovalRequest> = {}) => expect(await w.requestApproval({ container_id: SES, repository: "acme/Web", issue: 12, pr: 100, step: "approve", what: TITLE, digest: DIGEST, material: MATERIAL, ...over })).toBe("recorded");
  const input = (over: Partial<LocalInputRow> = {}) => {
    const row = { schema_version: 2, version: 1, incarnation: INC, machine_id: MCH, input_id: `inp_${uuid(1)}`, container_id: SES, session_id: "talk-1", question_id: null, answers: ["続けて"], state: "pending", created_at: isoOf(w.now.ms), expire_at: Math.floor(w.now.ms / 1000) + 86_400, ...over } as LocalInputRow;
    w.table.seed("local", writeRow(localInputCodec, row));
    return { pk: PK, sk: `INPUT#${row.input_id}` };
  };
  const drop = (table: "local" | "decisions", prefix: string) => {
    const row = w.table.rows(table).find(({ sk }) => String(sk).startsWith(prefix))!;
    return w.db.transactWrite([{ table, op: "delete", key: { pk: String(row["pk"]), sk: String(row["sk"]) }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
  };
  const watch = () => w.table.row("local", { pk: PK, sk: "FRONTCHECK" });
  const inputs = () => w.table.rows("local").filter(({ sk }) => String(sk).startsWith("INPUT#"));
  const decisions = () => structuredClone(w.table.rows("decisions"));
  return { ...at, w, pull, logs, waits, minutes, ask, input, drop, watch, inputs, decisions };
}
const recordsOf = (bodies: readonly Body[]) => bodies.flatMap(({ front_records = [] }) => front_records);
const fixesOf = (bodies: readonly Body[]) => bodies.flatMap(({ front_fixes_wanted = [] }) => front_fixes_wanted);
/** 初めて見つけたと知らせた、何分目か。見つからなければ -1 */
const foundAt = (bodies: readonly Body[]): number => bodies.findIndex(({ front_records = [] }) => front_records.some(({ found }) => Number(found) > 0)) + 1 || -1;

afterEach(() => void vi.useRealTimers());

describe("食い違いを見つける", () => {
  it("待っているのが nd-factory 自身のチェックだけで承認が出ないと、10 分のうちに見つける（#3671 の形）", async () => {
    const at = await pc();
    await at.ask();
    at.pull.now = OWN_CHECK_ONLY;
    const bodies = await at.minutes(10);
    expect(foundAt(bodies)).toBeGreaterThan(0);
    expect(recordsOf(bodies)).toMatchObject([{ session_id: SES, target: "request", reason: "ci_pending_own", found: 1, fixed: 0, asked: 0, noticed: 0 }]);
  });

  it("サーバーに依頼の行が無いと見つけ、資料を求め直す", async () => {
    const at = await pc();
    const bodies = await at.minutes(16);
    expect(recordsOf(bodies)).toMatchObject([{ target: "request", reason: "request_missing", found: 1 }]);
    expect(fixesOf(bodies)[0]).toEqual({ kind: "material", session_id: SES, digest: DIGEST });
  });

  it("nd ランタイムは待っていないのに依頼が一覧に残ると見つけ、待っている一覧を読み直させる", async () => {
    const at = await pc();
    await at.ask();
    await at.drop("decisions", "OPEN#");
    const bodies = await at.minutes(10, at.waits());
    expect(recordsOf(bodies)).toMatchObject([{ target: "settled_request", reason: "still_listed", found: 1 }]);
    expect(fixesOf(bodies)[0]).toEqual({ kind: "waiting", session_id: SES });
  });

  it("文が渡らないままだと見つけ、PC を起こす", async () => {
    const at = await pc();
    at.w.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: isoOf(NOW), expire_at: NOW / 1_000 + 86_400 } as never));
    const key = at.input();
    const before = at.w.table.row("local", key);
    const bodies = await at.minutes(16, at.waits());
    expect(recordsOf(bodies)).toMatchObject([{ target: "talk", reason: "undelivered", found: 1 }]);
    // 見つけた回と、その次の回の 2 回まで
    expect(at.connections.posted.map(({ connectionId }) => connectionId)).toEqual(["conn-1", "conn-1"]);
    expect(at.w.table.row("local", key)).toEqual(before);
  });

  it("回答が渡らないままだと見つける", async () => {
    const at = await pc();
    await at.ask();
    const row = () => at.w.table.rows("decisions").find(({ sk }) => String(sk).startsWith("APPROVAL#"))!;
    at.w.table.seed("decisions", { ...row(), state: "answered", answer_id: uuid(5), delivery: "pending", waiting_since: undefined } as never);
    expect(recordsOf(await at.minutes(16))).toMatchObject([{ target: "talk", reason: "undelivered", found: 1 }]);
  });
});

describe("正しい理由で出していない間", () => {
  it("ほかのチェックが動いている間は 3 時間まで待ち、超えたら見つける", async () => {
    const at = await pc();
    await at.ask();
    at.pull.now = { ci: "pending", waiting_on: "others" };
    const found = foundAt(await at.minutes(200));
    expect(found).toBeGreaterThan(180);
    expect(found).toBeLessThanOrEqual(190);
    // 1 時間に 12 回までと、知らせた次の 1 分の 1 回。知らせると PC の印が進み、照らした時刻を残せない
    expect(at.pull.reads).toBeLessThanOrEqual(41);
  }, 60_000);

  it("一時停止中のセッションの文と回答は、食い違いと数えない", async () => {
    const at = await pc();
    at.input();
    await at.minutes(2, at.waits());
    at.w.table.seed("local", { ...at.container(SES), state: "paused", paused_at: isoOf(at.w.now.ms) });
    const bodies = await at.minutes(40, { ...at.waits(), containers: { state: "ready", sessions: [{ session_id: SES, state: "paused" }] } });
    expect([recordsOf(bodies), fixesOf(bodies)]).toEqual([[], []]);
    expect(at.watch()?.["candidates"]).toMatchObject([{ target: "talk", reason: "paused", over_rounds: 0 }]);
  });

  it("PC の接続が切れていた間は時間を進めず、つながり直した回に照らして続きから数える", async () => {
    const at = await pc();
    await at.ask();
    at.pull.now = { ci: "none" };
    await at.minutes(21);
    const [before] = at.watch()?.["candidates"] as { reason_ms: number }[];
    await at.beat(at.waits(DIGEST), 40 * MINUTE);
    expect(at.mark()["front_checked_at"]).toBe(isoOf(at.w.now.ms));
    expect(at.watch()?.["candidates"]).toMatchObject([{ reason: "ci_none", reason_ms: before?.reason_ms, over_rounds: 0 }]);
    expect(foundAt(await at.minutes(9))).toBe(-1);
    expect(foundAt(await at.minutes(11))).toBeGreaterThan(0);
  });

  it("セッションを再開した後は、間隔を待たずに照らす", async () => {
    const at = await pc();
    await at.ask();
    await at.minutes(2);
    const checked = at.mark()["front_checked_at"];
    at.w.table.seed("local", { ...at.container(SES), unpaused_at: isoOf(at.w.now.ms) });
    await at.minutes(1);
    expect(at.mark()["front_checked_at"]).not.toBe(checked);
  });

  it("会話が受け取るのを待っている文と、その後ろの文は、食い違いと数えない", async () => {
    const at = await pc();
    at.input({ state: "claimed" });
    at.input({ input_id: `inp_${uuid(2)}` });
    const bodies = await at.minutes(40, { ...at.waits(), front_unsettled: { inputs: [`inp_${uuid(1)}`], answers: [] } });
    expect([recordsOf(bodies), fixesOf(bodies)]).toEqual([[], []]);
  });

  it("送信の一時停止の間は、前に見えたものの時間を止める", async () => {
    const at = await pc();
    await at.ask();
    at.pull.now = { ci: "none" };
    await at.minutes(11);
    await at.minutes(30, { paused: true, containers: undefined });
    expect(at.watch()?.["candidates"]).toMatchObject([{ reason: "paused", over_rounds: 0 }]);
  });
});

describe("自動の直し", () => {
  it("資料が届いて一致すると、次の回で直ったと残し、候補を消す", async () => {
    const at = await pc();
    expect(fixesOf(await at.minutes(11))).toHaveLength(1);
    await at.ask();
    expect(recordsOf(await at.minutes(6))).toMatchObject([{ target: "request", reason: "request_missing", found: 0, fixed: 1 }]);
    expect(at.watch()?.["candidates"]).toBeUndefined();
  });

  it("頼んだだけでは直ったとせず、2 回まで頼む", async () => {
    const at = await pc();
    const bodies = await at.minutes(40);
    expect(fixesOf(bodies)).toHaveLength(2);
    expect(recordsOf(bodies).every(({ fixed }) => fixed === 0)).toBe(true);
  });

  it("依頼の中身・状態・答えを変えない", async () => {
    const at = await pc();
    await at.ask();
    await at.drop("decisions", "OPEN#");
    const before = at.decisions();
    expect(fixesOf(await at.minutes(40, at.waits()))).toHaveLength(2);
    expect(at.decisions()).toEqual(before);
  });

  it("渡し始めた文と回答は渡し直さず、結果だけを求める", async () => {
    const at = await pc();
    await at.ask();
    const approval = at.w.table.rows("decisions").find(({ sk }) => String(sk).startsWith("APPROVAL#"))!;
    at.w.table.seed("decisions", { ...approval, state: "answered", answer_id: uuid(5), delivery: "delivering", waiting_since: undefined } as never);
    const key = at.input({ state: "claimed" });
    const before = [at.w.table.row("local", key), at.decisions()];
    const bodies = await at.minutes(16);
    expect(fixesOf(bodies.filter(({ front_fixes_wanted }) => front_fixes_wanted !== undefined).slice(0, 1))).toEqual([
      { kind: "result", session_id: SES, of: "answer", id: uuid(5) },
      { kind: "result", session_id: SES, of: "input", id: `inp_${uuid(1)}` },
    ]);
    expect(fixesOf(bodies).every((fix) => (fix as { kind: string }).kind === "result")).toBe(true);
    expect([at.w.table.row("local", key), at.decisions()]).toEqual(before);
  });
});

describe("記録", () => {
  it("PC が受け取ったと返すまで送り直し、返したら消す。題・名前・文・リポジトリは載せない", async () => {
    const at = await pc();
    await at.ask();
    at.pull.now = OWN_CHECK_ONLY;
    const untaken = (await at.minutes(13, undefined, false)).filter(({ front_records }) => front_records !== undefined);
    expect(untaken.length).toBeGreaterThan(3);
    const [first] = recordsOf(untaken);
    expect(recordsOf(untaken).every(({ record_id }) => record_id === first?.record_id)).toBe(true);
    expect(Object.keys(first!).sort()).toEqual(["asked", "fixed", "found", "lasted_ms", "noticed", "reason", "record_id", "session_id", "target"]);
    const [, after] = await at.minutes(2);
    expect(after?.front_records).toBeUndefined();
    const stored = JSON.stringify([untaken.map(({ front_records }) => front_records), at.watch()]);
    for (const text of [TITLE, "承認する", "acme"]) expect(stored).not.toContain(text);
  });

  it("同じ数を、名前も ID も無い集計として API のログに残す", async () => {
    const at = await pc();
    await at.ask();
    at.pull.now = OWN_CHECK_ONLY;
    await at.minutes(10);
    const lines = at.logs.filter((line) => line.includes("front_checked"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ front_checked: [{ target: "request", reason: "ci_pending_own", found: 1, fixed: 0, asked: 0, noticed: 0 }] });
    for (const text of [MCH, SES, OWNER, PRJ, DIGEST, TITLE, "acme"]) expect(lines[0]).not.toContain(text);
  });
});

describe("照らす段を止めるものと、止めないもの", () => {
  it("トグルが Off の間は照らさず、On に戻すと次の回から照らす", async () => {
    const at = await pc({ isOn: false });
    await at.ask();
    at.pull.now = OWN_CHECK_ONLY;
    const before = at.watch();
    expect(recordsOf(await at.minutes(15))).toEqual([]);
    expect([at.pull.reads, at.mark()["front_checked_at"], at.watch()]).toEqual([0, undefined, before]);
    at.flag("front_check", true);
    expect(foundAt(await at.minutes(10))).toBeGreaterThan(0);
  });

  it("照らす段は人の操作も会話の AI への頼みも無しに 5 分ごとに始まり、食い違いが無ければ何も出さない", async () => {
    const at = await pc();
    await at.ask();
    const checked = new Set<unknown>();
    for (let n = 0; n < 60; n += 1) {
      const [body] = await at.minutes(1);
      expect([body?.front_fixes_wanted, body?.front_records]).toEqual([undefined, undefined]);
      checked.add(at.mark()["front_checked_at"]);
    }
    expect(checked.size).toBe(12);
    expect(at.pull.reads).toBe(12);
    expect(at.inputs()).toEqual([]);
  });

  const failures: readonly [string, () => Promise<never>][] = [
    ["例外を投げた", async () => Promise.reject(new Error("acme"))],
    ["時間を超えた", () => new Promise<never>(() => {})],
  ];
  it.each(failures)("照らす段が%sときも、応答は照らさないときと同じで、短い道の控えも残る", async (_name, fail) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sent = async (isOn: boolean) => {
      const at = await pc({ isOn });
      await at.minutes(2, at.waits());
      const { get } = at.w.db;
      let failed = 0;
      // 見張りの行は、照らす段だけが読む
      vi.spyOn(at.w.db, "get").mockImplementation((table, key, consistent) => (key.sk === "FRONTCHECK" ? ((failed += 1), fail()) : get(table, key, consistent)));
      let isDone = false;
      const waiting = at.minutes(6, at.waits()).finally(() => (isDone = true));
      while (!isDone) {
        await new Promise((resolve) => setImmediate(resolve));
        if (failed > 0) await vi.advanceTimersByTimeAsync(FRONT_CHECK_LIMIT_MS);
      }
      const bodies = (await waiting).map(({ token: _token, ...body }) => body);
      return { bodies, beat: at.mark()["settled_beat"] as { asks: number } | undefined, failed };
    };
    const [on, off] = [await sent(true), await sent(false)];
    expect(on.failed).toBeGreaterThan(0);
    expect(off.failed).toBe(0);
    expect(on.beat).toBeDefined();
    const plain = (bodies: readonly Record<string, unknown>[]) => bodies.map(({ feature_flags: _flags, ...body }) => body);
    expect(plain(on.bodies)).toEqual(plain(off.bodies));
  });

  it("使える機能を知らせない PC では、待っている一覧で分かるものだけを照らし、応答に載せない", async () => {
    const at = await pc({ features: [] });
    await at.ask();
    at.pull.now = OWN_CHECK_ONLY;
    at.input({ state: "claimed" });
    const bodies = await at.minutes(16);
    expect(bodies.some((body) => "front_fixes_wanted" in body || "front_records" in body)).toBe(false);
    expect(at.watch()?.["candidates"]).toMatchObject([{ target: "request", reason: "ci_pending_own", over_rounds: 2 }]);

    const settled = await pc({ features: [] });
    await settled.ask();
    await settled.drop("decisions", "OPEN#");
    await settled.minutes(10, settled.waits());
    expect(settled.watch()?.["candidates"]).toMatchObject([{ target: "settled_request", reason: "still_listed", over_rounds: 2, fixes: 0 }]);
  });
});

describe("見張りの行の片付け", () => {
  /** 依頼が終わって、待っているものが無くなった PC */
  async function settled() {
    const at = await pc();
    await at.ask();
    await at.minutes(1);
    expect(at.watch()).toBeDefined();
    return at;
  }

  it("待っているものも食い違いも無くなると消える", async () => {
    const at = await settled();
    await at.minutes(6, at.waits());
    expect(at.watch()).toBeUndefined();
  });

  it("読んだ後に別の依頼が作られていれば、消えずに残る", async () => {
    const at = await settled();
    const { transactWrite } = at.w.db;
    let raced = 0;
    at.w.db.transactWrite = async (items) => {
      if (items.some(({ key, op }) => key.sk === "FRONTCHECK" && op === "delete") && raced === 0) {
        raced += 1;
        await transactWrite([frontWatchWrite({ machine_id: MCH, user_id: OWNER })]);
      }
      return transactWrite(items);
    };
    await at.minutes(5, at.waits());
    expect([raced, at.watch()?.["purge_pending"]]).toEqual([1, "1"]);
  });
});

describe("直らない食い違いを、会話へ頼み、持ち主に知らせる", () => {
  type State = { readonly kind: "waiting" | "ended"; readonly at: string };
  /** 直しの無い食い違い（依頼は取り消し済みで、nd ランタイムは待っている）を持つ PC。会話は role ごとに 1 つ置く */
  async function stuck(given: Parameters<typeof pc>[0] = {}) {
    const at = await pc(given);
    await at.ask();
    const pending = at.w.table.rows("decisions").find(({ sk }) => String(sk).startsWith("APPROVAL#"))!;
    const approval = (over: object) => at.w.table.seed("decisions", { ...pending, ...over } as never);
    const settle = () => approval({ state: "canceled", waiting_since: undefined });
    settle();
    const talk = (role: "organizer" | "butler", state?: State) =>
      at.w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: `${role}-1`, name: role, role, started_at: isoOf(NOW - MINUTE), files: {}, next_seq: 0, expire_at: Math.floor(NOW / 1000) + 90 * 86_400, ...(state === undefined ? {} : { state }) } as never));
    const session = (over: Partial<SessionContainerRow>) => at.w.table.seed("local", { ...at.container(SES), ...over } as never);
    const asks = () => at.inputs().filter(({ origin }) => origin === "ask_conversation") as unknown as LocalInputRow[];
    const notices = () => at.w.table.rows("notices").filter(({ kind }) => kind === "front");
    return { ...at, approval, settle, reopen: () => approval({}), talk, session, asks, notices };
  }
  const ENDED: State = { kind: "ended", at: isoOf(NOW - 30_000) };
  const sumOf = (bodies: readonly Body[], kind: "asked" | "noticed") => recordsOf(bodies).reduce((sum, record) => sum + Number(record[kind]), 0);

  it("オーガナイザーへ 1 回だけ頼み、20 分たっても続いていれば、持ち主に 1 回だけ知らせる", async () => {
    const at = await stuck();
    at.talk("organizer");
    at.talk("butler");
    const first = await at.minutes(10);
    expect(at.asks()).toMatchObject([{ session_id: "organizer-1", state: "pending" }]);
    const [text] = at.asks()[0]!.answers;
    for (const part of [DIGEST, "待っている", "フロントに出していない", "settled", "承認・回答・取り下げを代わりに行わないで"]) expect(text).toContain(part);
    for (const secret of [TITLE, "acme"]) expect(text).not.toContain(secret);
    expect([sumOf(first, "asked"), at.notices().length]).toEqual([1, 0]);
    // 頼んだ文があることを、次のハートビートの応答で伝える
    expect((await at.minutes(1))[0]).toMatchObject({ has_inputs: true });
    await at.minutes(13);
    expect(at.notices()).toEqual([]);
    const later = await at.minutes(120);
    expect(at.notices()).toMatchObject([{ user_id: OWNER, target_id: MCH, front: { kinds: ["request"] } }]);
    expect([at.asks().length, sumOf(later, "asked"), sumOf(later, "noticed")]).toEqual([1, 0, 1]);
  });

  it.each([["無い", undefined], ["終わっている", ENDED]] as const)("オーガナイザーの会話が%sときは、動いているバトラーへだけ頼み、10 分で持ち主に知らせる", async (_name, organizer) => {
    const at = await stuck();
    if (organizer !== undefined) at.talk("organizer", organizer);
    at.talk("butler");
    await at.minutes(7);
    expect(at.asks()).toMatchObject([{ session_id: "butler-1" }]);
    expect(at.container(SES)["state"]).toBe("running");
    await at.minutes(8);
    expect(at.notices()).toEqual([]);
    await at.minutes(7);
    expect([at.notices().length, at.asks().length]).toEqual([1, 1]);
  });

  it("頼む会話が 1 つも無ければ、すぐ持ち主に知らせる", async () => {
    const at = await stuck();
    const bodies = await at.minutes(10);
    expect([at.asks().length, at.notices().length, sumOf(bodies, "asked"), sumOf(bodies, "noticed")]).toEqual([0, 1, 0, 1]);
  });

  it("直って再び起きると、また頼む", async () => {
    const at = await stuck();
    at.talk("organizer");
    await at.minutes(10);
    at.reopen();
    expect(recordsOf(await at.minutes(10)).some(({ fixed }) => fixed === 1)).toBe(true);
    expect(at.watch()?.["candidates"]).toBeUndefined();
    at.settle();
    await at.minutes(15);
    expect([at.asks().length, at.notices().length]).toEqual([2, 0]);
  });

  it("渡らないままの頼みの文を、新しい食い違いとして数えない", async () => {
    const at = await stuck();
    at.talk("organizer");
    const bodies = await at.minutes(90);
    expect(recordsOf(bodies).every(({ target }) => target === "request")).toBe(true);
    expect(at.asks()).toHaveLength(1);
  });

  it("同じ回に見つかった同じセッションの分は、1 つの文と 1 通にまとめる", async () => {
    const at = await stuck();
    at.talk("organizer");
    const other = "b".repeat(64);
    await at.ask({ digest: other, issue: 13, pr: 101 });
    for (const row of at.w.table.rows("decisions").filter(({ sk, state }) => String(sk).startsWith("APPROVAL#") && state === "waiting")) at.w.table.seed("decisions", { ...row, state: "canceled", waiting_since: undefined } as never);
    const bodies = await at.minutes(40, at.waits(DIGEST, other));
    expect(at.asks()).toHaveLength(1);
    for (const digest of [DIGEST, other]) expect(at.asks()[0]!.answers[0]).toContain(digest);
    expect([at.notices().length, sumOf(bodies, "asked"), sumOf(bodies, "noticed")]).toEqual([1, 2, 2]);
  });

  it("1 つの文に書くのは 10 件までで、残りは件数を書く", async () => {
    const at = await stuck();
    at.talk("organizer");
    const others = Array.from({ length: 11 }, (_, n) => (n + 16).toString(16).repeat(32));
    for (const [n, digest] of others.entries()) await at.ask({ digest, issue: 13 + n, pr: 101 + n });
    for (const row of at.w.table.rows("decisions").filter(({ sk, state }) => String(sk).startsWith("APPROVAL#") && state === "waiting")) at.w.table.seed("decisions", { ...row, state: "canceled", waiting_since: undefined } as never);
    await at.minutes(10, at.waits(DIGEST, ...others));
    expect(at.asks()).toHaveLength(1);
    const text = at.asks()[0]!.answers[0]!;
    expect([text.split("- 対象: ").length - 1, text.includes("- ほかに 2 件")]).toEqual([10, true]);
  });

  it("1 回に扱うのは 40 セッションまでで、残りの数を返し、残りには印を付けない", async () => {
    const ids = Array.from({ length: 42 }, (_, n) => `ses_${uuid(n + 1)}`);
    const due = ids.map((session_id) => ({ kind: "ask", target: { name: "request", reasons: {} }, candidate: { session_id, reason: "settled" } }) as unknown as FrontDue);
    const sessions = new Map(ids.map((session_id) => [session_id, { session_id } as unknown as SessionContainerRow]));
    const local = { frontAsks: async () => ({ talkOf: () => ({ kind: "talk", to: "organizer" }), writes: () => [] }) };
    const steps = await frontSteps({ auth: { machineId: MCH, row: {} }, request: {}, deps: {}, local, audit: {}, nowMs: NOW } as never, due, sessions);
    expect([steps.asked.length, steps.next.size, steps.remaining]).toEqual([40, 40, 2]);
  });

  it("頼んで知らせるまで通しても、依頼の中身・状態・答えを変えない", async () => {
    const at = await stuck();
    at.talk("organizer");
    const before = at.decisions();
    await at.minutes(60);
    expect(at.notices()).toHaveLength(1);
    expect(at.decisions()).toEqual(before);
  });

  it("トグルが Off の間は頼まず、知らせず、始め直さない。On に戻すと頼む", async () => {
    const at = await stuck({ isOn: false });
    at.talk("organizer", ENDED);
    await at.minutes(60);
    expect([at.asks(), at.notices(), at.container(SES)["state"]]).toEqual([[], [], "running"]);
    at.talk("organizer");
    at.flag("front_check", true);
    await at.minutes(10);
    expect(at.asks()).toHaveLength(1);
  });

  it("直しの頼みを読めない版の nd ランタイムでは、直しを飛ばして会話へ頼む", async () => {
    const at = await stuck({ features: [] });
    at.talk("organizer");
    await at.drop("decisions", "APPROVAL#");
    await at.drop("decisions", "OPEN#");
    await at.minutes(20);
    expect(at.asks()).toHaveLength(1);
    expect(at.asks()[0]!.answers[0]).toContain("request_missing");
  });

  describe("会話だけが終わっている", () => {
    it("1 回だけ始め直し、会話が動けば頼む", async () => {
      const at = await stuck();
      at.talk("organizer", ENDED);
      await at.minutes(6);
      expect(at.container(SES)).toMatchObject({ state: "resuming", instruction: "start", generation: 2 });
      expect([at.asks(), at.notices()]).toEqual([[], []]);
      at.session({ state: "running", instruction: null, step: null });
      at.talk("organizer");
      await at.minutes(6);
      expect(at.asks()).toMatchObject([{ session_id: "organizer-1" }]);
      expect([at.notices(), at.container(SES)["generation"]]).toEqual([[], 2]);
    });

    it.each([
      ["再開の途中のまま", {}],
      ["始め直しに失敗した", { state: "failed", instruction: null, step: "claude", problem: { code: "claude_failed", text: "" } }],
      ["会話がまた終わっている", { state: "running", instruction: null, step: null }],
    ] as const)("始め直して 10 分たっても動かなければ（%s）、もう始め直さず、持ち主に 1 回知らせる", async (_name, over) => {
      const at = await stuck();
      at.talk("organizer", ENDED);
      await at.minutes(6);
      at.session(over as Partial<SessionContainerRow>);
      // コンテナの様子を載せず、行の状態を保つ
      const beat = { ...at.waits(DIGEST), containers: undefined };
      await at.minutes(8, beat);
      expect(at.notices()).toEqual([]);
      await at.minutes(60, beat);
      expect([at.notices().length, at.asks().length, at.container(SES)["generation"]]).toEqual([1, 0, 2]);
    });

    it("終わったばかりの会話は、次の回まで見分けない", async () => {
      const at = await stuck();
      at.talk("organizer", { kind: "ended", at: isoOf(NOW + 5 * MINUTE) });
      await at.minutes(6);
      expect([at.container(SES)["state"], at.asks(), at.notices()]).toEqual(["running", [], []]);
      await at.minutes(5);
      expect(at.container(SES)["state"]).toBe("resuming");
    });

    it("待機モードのセッションは始め直さず、持ち主に知らせる", async () => {
      const at = await stuck();
      at.talk("organizer", ENDED);
      at.session({ standby_at: isoOf(NOW) });
      await at.minutes(10);
      expect([at.container(SES)["state"], at.container(SES)["generation"], at.notices().length]).toEqual(["running", 1, 1]);
    });

    it.each([["停止", "stopped"], ["一時停止", "paused"]] as const)("人が「%s」を押したセッションは、始め直さず、頼まず、すぐには知らせない", async (_name, state) => {
      const at = await stuck();
      at.talk("organizer", ENDED);
      at.session({ state });
      const beat = { ...at.waits(DIGEST), containers: { state: "ready", sessions: [{ session_id: SES, state }] } };
      await at.minutes(60, beat);
      expect([at.container(SES)["state"], at.container(SES)["generation"], at.asks(), at.notices()]).toEqual([state, 1, [], []]);
    });
  });

  it("止まっていたセッションを再開すると照らし直し、まだ食い違っていれば頼む", async () => {
    const at = await stuck();
    at.talk("organizer");
    at.session({ state: "stopped" });
    await at.minutes(30, { ...at.waits(DIGEST), containers: { state: "ready", sessions: [{ session_id: SES, state: "stopped" }] } });
    expect(at.asks()).toEqual([]);
    at.session({ state: "running", resumed_at: isoOf(at.w.now.ms) });
    await at.minutes(11);
    expect(at.asks()).toHaveLength(1);
  });

  it("止まったままの食い違いは、24 時間で持ち主に知らせ、始め直さない", async () => {
    const at = await stuck();
    at.talk("organizer");
    at.session({ state: "stopped" });
    const beat = { ...at.waits(DIGEST), containers: { state: "ready", sessions: [{ session_id: SES, state: "stopped" }] } };
    await at.minutes(2, beat);
    const [candidate] = at.watch()?.["candidates"] as object[];
    at.w.table.seed("local", { ...at.watch(), candidates: [{ ...candidate, reason_ms: 24 * 60 * MINUTE }] } as never);
    await at.minutes(12, beat);
    expect([at.notices().length, at.asks().length, at.container(SES)["state"]]).toEqual([1, 0, "stopped"]);
  });
});

describe("渡し終えた扱いなのに、nd ランタイムが持ち続けている回答", () => {
  const ANSWER = uuid(5);
  /** サーバーが渡し終えて待ちの行を消した後。セッションは、前に答えた問いの索引だけが知っている */
  async function delivered() {
    const at = await pc();
    await at.ask();
    const approval = at.w.table.rows("decisions").find(({ sk }) => String(sk).startsWith("APPROVAL#"))!;
    at.w.table.seed("decisions", { ...approval, state: "answered", answer_id: ANSWER, delivery: "delivered", waiting_since: undefined } as never);
    await at.drop("decisions", "OPEN#");
    const index = writeRow(answeredDigestCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, digest: DIGEST, approval_id: approval["approval_id"], project_id: PRJ, expire_at: NOW / 1_000 + 86_400 } as never);
    at.w.table.seed("local", index);
    const keeps = (...answers: string[]) => ({ ...at.waits(), front_unsettled: { inputs: [], answers } });
    return { ...at, keeps };
  }

  it("待ってよい長さを超えると見つけ、会話へ渡し直さず、結果の送り直しだけを頼む", async () => {
    const at = await delivered();
    const before = at.decisions();
    expect(foundAt(await at.minutes(5, at.keeps(ANSWER)))).toBe(-1);
    const bodies = await at.minutes(11, at.keeps(ANSWER));
    expect(recordsOf(bodies)[0]).toMatchObject({ session_id: SES, target: "talk", reason: "result_missing", found: 1 });
    expect(fixesOf(bodies)[0]).toEqual({ kind: "result", session_id: SES, of: "answer", id: ANSWER });
    expect(at.decisions()).toEqual(before);
    expect(bodies.some((body) => "has_approval_answers" in body)).toBe(false);
  });

  it("索引が期限で消えても、知らせ続けている間は直ったと数えず、知らせなくなると直ったと残す", async () => {
    const at = await delivered();
    await at.minutes(12, at.keeps(ANSWER));
    await at.drop("local", "ANSWERED#");
    expect(recordsOf(await at.minutes(5, at.keeps(ANSWER))).every(({ fixed }) => fixed === 0)).toBe(true);
    expect(at.watch()?.["candidates"]).toMatchObject([{ ref: ANSWER }]);
    expect(recordsOf(await at.minutes(6, at.keeps())).map(({ fixed }) => fixed)).toContain(1);
  });

  it("すぐに持たなくなった回答は、数えない", async () => {
    const at = await delivered();
    await at.minutes(3, at.keeps(ANSWER));
    expect(recordsOf(await at.minutes(20, at.keeps()))).toEqual([]);
  });
});

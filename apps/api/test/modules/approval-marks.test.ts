import type { ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type ApprovalMaterial, approvalCodec, type ApprovalRow, openApprovalCodec } from "@nd-factory/contracts/rows/decisions";
import { localSessionCodec, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { machineMarkCodec } from "@nd-factory/contracts/rows/local/change-marks";
import { frontWatchCodec } from "@nd-factory/contracts/rows/local/front-watches";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { describe, expect, it } from "vitest";
import { closeMachineApprovals } from "../../src/modules/decisions/index.ts";
import * as harness from "./machine-harness.ts";
import { human, id, INC, MCH, OWNER, PRJ, SES, TEAM, uuid, world } from "./world.ts";

// 承認の依頼の書き込みが進める PC の変化の印（docs/nd-factory/detail/database.md の「印を進める場所」、docs/nd-factory/detail/machines.md の「席の確かめ」）。
// フィーチャートグル change_marks は、どのテストでも既定の Off のままである

const MINUTE = 60_000;
const [D1, D2] = ["a".repeat(64), "b".repeat(64)];
const PK = `MACHINE#${MCH}`;
const isoOf = (ms: number) => new Date(ms).toISOString();

const ASK: NonNullable<ApprovalMaterial["ask"]> = {
  question_id: "0123456789abcdef0123456789abcdef",
  source: "ndf-ask:environment",
  question: "検証環境を足すか",
  blocked: "e2e の場所が決まらない",
  findings: ["環境は 1 つ"],
  evidence: [{ kind: "file", ref: "src/env.ts:10-12", command: null, note: null, url: null, excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }],
  options: [
    { label: "足す", changes: "費用が増える", compare: [{ name: "費用", value: "増える" }], sample: null },
    { label: "足さない", changes: "待つ", compare: [{ name: "費用", value: "変わらない" }], sample: null },
  ],
  recommendation: { option: "足さない", reason: "待ちは 1 日" },
  changes_if: null,
  reversible: "後から足せる",
  asked_at: "2026-12-13T14:00:00.000Z",
};
const RELAY = {
  language: "ja" as const,
  title: "検証環境を足してよいか",
  summary: "共有の環境は来週まで埋まっている",
  options: [
    { label: "今月だけ足す", description: "費用が増える", option: "足す" },
    { label: "待つ", description: "1 週間遅れる", option: "足さない" },
  ],
  recommendation: { option: "待つ", reason: "急がない" },
  premise: "検証環境の話",
  problem: "場所が足りない",
  to_decide: "足すか",
  free_text: true,
  evidence: [
    { kind: "file" as const, ref: "src/env.ts", command: null, note: null, url: null, excerpt: "", clipped: false, redacted: false },
    { kind: "issue" as const, ref: "acme/web#34", command: null, note: null, url: "https://github.com/acme/web/issues/34", excerpt: "月で絞る", clipped: false, redacted: false },
  ],
};

let ids = 0x7000;
/** ワーカーが質問を出せるセッションのある PC。triager の会話があれば、その者が先に捌く */
function pc(triager: "organizer" | "butler" | null = null) {
  const w = world();
  w.session();
  w.machine(MCH, OWNER, { last_heartbeat_at: isoOf(w.now.ms + 86_400_000) });
  if (triager !== null) {
    const talk = { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, name: "", started_at: isoOf(w.now.ms), files: {}, next_seq: 1, expire_at: Math.floor(w.now.ms / 1000) + 86_400 } as const;
    w.table.seed("local", writeRow(localSessionCodec, { ...talk, session_id: `${triager}-1`, role: triager }));
  }
  const mark = () => w.table.row("local", { pk: PK, sk: "MARK" });
  const approvals = () => Number(mark()?.["approvals"] ?? 0);
  const due = () => mark()?.["next_triage_due_at"];
  const ask = async (digest = D1) => {
    const material: ApprovalMaterial = { summary: null, design_review: null, diff: null, merge: null, ask: ASK, unknown_fields: [], truncated: [] };
    const request: ApprovalRequest = { container_id: SES, repository: "acme/web", issue: null, pr: null, step: "ask", what: ASK.question, digest, material, issuer: "worker" };
    expect(await w.requestApproval(request)).toBe("recorded");
  };
  const row = (digest = D1) => w.table.rows("decisions").find((r) => String(r["sk"]).startsWith("APPROVAL#") && r["material_digest"] === digest);
  const answer = () => w.call(human(OWNER), "approvals.answer", { approval_id: row()?.["approval_id"], version: row()?.["version"], material_digest: D1, answer: "reply", option: "足す" });
  const triage = (item: object, digest = D1) => w.triages([{ request_id: uuid((ids += 1)), container_id: SES, digest, ...item } as never]);
  const waits = (digests: string[]) => w.waits([{ container_id: SES, repository: "acme/web", digests }]);
  return { w, mark, approvals, due, ask, row, answer, triage, waits };
}
const REPLY = { action: "answer", word: "reply", option: "足さない" };

describe("承認の依頼の書き込みと番号 approvals", () => {
  it("出す・答える・渡す・渡せずに待ちへ戻す・取り下げる書き込みで進み、答えでは PC が受け取る asks も進む", async () => {
    const at = pc();
    const seen = [at.approvals()];
    const step = async (work: () => Promise<unknown>) => {
      await work();
      seen.push(at.approvals());
    };
    await step(() => at.ask());
    const asks = Number(at.mark()?.["asks"]);
    await step(async () => expect(await at.answer()).toMatchObject({ ok: true }));
    expect(at.mark()).toMatchObject({ asks: asks + 1 });
    const answer_id = String(at.row()?.["answer_id"]);
    await step(async () => expect(await at.w.answers()).toHaveLength(1));
    await step(async () => expect(await at.w.answerFailed({ answer_id, container_id: SES, digest: D1, result: "failed", reason: "answer_unavailable", text: null } as never)).toBe("recorded"));
    await step(() => at.waits([]));
    expect(at.row()).toMatchObject({ state: "canceled" });
    for (const [n, value] of seen.entries()) if (n > 0) expect(value).toBeGreaterThan(seen[n - 1]!);
  });

  it("答えが条件の外れか衝突で断られたら、行も番号も変わらない", async () => {
    const at = pc();
    await at.ask();
    const before = () => [at.mark(), at.w.table.rows("decisions").filter((r) => !String(r["sk"]).startsWith("OPEN#"))];
    const kept = before();
    at.w.table.failNext(...Array.from({ length: 12 }, () => "conflict" as const));
    expect(await at.answer()).not.toMatchObject({ ok: true });
    expect(before()).toEqual(kept);

    // 読んだ後、書く前に、待ちの印が変わった
    const refused = pc();
    await refused.ask();
    const { transactWrite } = refused.w.db;
    const held = [refused.mark(), refused.row()];
    refused.w.db.transactWrite = async (items) => {
      if (items.some(({ key }) => String(key.sk).startsWith("APPROVAL#"))) {
        const open = refused.w.table.rows("decisions").find((r) => String(r["sk"]).startsWith("OPEN#"));
        if (open !== undefined) refused.w.table.seed("decisions", { ...open, approval_id: `apr_${uuid(0x99)}`, version: 9 });
      }
      return transactWrite(items);
    };
    expect(await refused.answer()).toMatchObject({ ok: false, reason: "state_mismatch" });
    expect([refused.mark(), refused.row()]).toEqual(held);
  });

  it("登録を解除した PC の依頼を片付けても、消した印の行を作り直さない", async () => {
    const at = pc("organizer");
    await at.ask();
    await at.w.db.transactWrite([{ table: "local", op: "delete", key: { pk: PK, sk: "MARK" }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
    await closeMachineApprovals(at.w.db, MCH, at.w.now.ms, at.w.log);
    expect(at.row()).toMatchObject({ state: "canceled" });
    expect(at.mark()).toBeUndefined();
  });
});

describe("持ち主が席を失った後の答え", () => {
  it("認可の後に席を失った人の答えは、受け付けて記録し、印は変えない", async () => {
    const at = pc();
    await at.ask();
    const before = at.mark();
    const { get } = at.w.db;
    at.w.db.get = async (table, key, consistent) => {
      // 認可は待ちの印を読まない
      if (String(key.sk).startsWith("OPEN#")) {
        at.w.db.get = get;
        await at.w.unseat(TEAM, OWNER);
      }
      return get(table, key, consistent);
    };
    expect(await at.answer()).toMatchObject({ ok: true });
    expect(at.row()).toMatchObject({ state: "answered" });
    expect(at.mark()).toEqual(before);
  });

  it("席を失った人の PC のオーガナイザーの答えも、受け付けて記録し、印は変えない", async () => {
    const at = pc("organizer");
    await at.ask();
    const before = at.mark();
    await at.w.unseat(TEAM, OWNER);
    expect(await at.triage(REPLY)).toEqual([{ result: "recorded", question_id: null }]);
    expect(at.row()).toMatchObject({ state: "answered" });
    expect(at.mark()).toEqual(before);
  });
});

describe("最も早い捌く期限", () => {
  it.each([["organizer", 20], ["butler", 10]] as const)("%s待ちの依頼が出ると最も早い期限になり、答え・人へ出す・取り下げで残りの期限になり、無くなれば空になる", async (triager, minutes) => {
    const at = pc(triager);
    const start = at.w.now.ms;
    const [first, second] = [isoOf(start + minutes * MINUTE), isoOf(start + (minutes + 5) * MINUTE)];
    await at.ask(D1);
    expect(at.due()).toBe(first);
    at.w.now.ms += 5 * MINUTE;
    await at.ask(D2);
    expect(at.due()).toBe(first);
    const before = at.approvals();
    expect(await at.triage(REPLY, D1)).toMatchObject([{ result: "recorded" }]);
    expect(at.due()).toBe(second);
    expect(at.approvals()).toBeGreaterThan(before);
    expect(await at.triage({ action: "escalate", relay: RELAY }, D2)).toMatchObject([{ result: "recorded" }]);
    expect(at.due()).toBeNull();

    const canceled = pc(triager);
    await canceled.ask();
    expect(canceled.due()).toBe(first);
    await canceled.waits([]);
    expect(canceled.due()).toBeNull();
  });
});

describe("PC が状態を送った後の印", () => {
  const [T1, T2, T3] = [TEAM, id("team", 0x11), id("team", 0x12)];
  const ses = (n: number) => `ses_${uuid(0x60 + n)}` as const;
  const common = { schema_version: 1, version: 1, incarnation: INC } as const;

  /** 続けて状態を送る PC。sessions は、その PC にあるコンテナと状態 */
  async function sending(seed: (e: harness.Env) => void, first: object) {
    const e = await harness.newEnv();
    for (const team_id of [T1, T2, T3]) e.table.seed("teams", writeRow(seatCodec, { ...common, team_id, user_id: harness.OWNER, role: "member", added_at: isoOf(harness.NOW) }));
    seed(e);
    let { token, nonce } = await harness.register(e, first as Record<string, unknown>);
    const beat = async (ms: number, body: object) => {
      e.clock.ms = harness.NOW + ms;
      const response = await harness.send(e, { token, nonce, body: harness.heartbeatBody(body as Record<string, unknown>) });
      expect(response.statusCode).toBe(200);
      [token, nonce] = [String(harness.bodyOf(response)["token"]), harness.serverNonceOf(response)];
    };
    const mark = () => e.table.row("local", { pk: PK, sk: "MARK" });
    return { e, beat, mark };
  }
  const container = (n: number, team_id: string, state: SessionContainerRow["state"]) =>
    writeRow(sessionContainerCodec, { ...common, machine_id: MCH, session_id: ses(n), project_id: PRJ, team_id, repository: "acme/web", branch: null, state, step: null, problem: null, unsaved: null, confirmed: null, instruction: null, generation: 1, name: `acme-${n}`, short_id: n, created_at: isoOf(harness.NOW), updated_at: isoOf(harness.NOW) } as never);
  const reported = (states: Readonly<Record<number, "running" | "stopped">>) => ({ containers: { state: "ready", sessions: Object.entries(states).map(([n, state]) => ({ session_id: ses(Number(n)), state })) } });

  it("動いているセッションのチームの ID が、開始・停止・チームの変更の後に、過不足なく一致する", async () => {
    const { e, beat, mark } = await sending(
      (env) => [container(1, T1, "running"), container(2, T2, "running"), container(3, T1, "running"), container(4, T3, "stopped")].forEach((row) => env.table.seed("local", row)),
      reported({ 1: "running", 2: "running", 3: "running", 4: "stopped" }),
    );
    expect(mark()?.["running_team_ids"]).toEqual([T1, T2]);
    await beat(2_000, reported({ 1: "running", 2: "stopped", 3: "running", 4: "running" }));
    expect(mark()?.["running_team_ids"]).toEqual([T1, T3]);
    // 同じセッションのチームが変わり、もう 1 つが止まった
    e.table.seed("local", container(1, T2, "running"));
    await beat(4_000, reported({ 1: "running", 2: "stopped", 3: "stopped", 4: "running" }));
    expect(mark()?.["running_team_ids"]).toEqual([T2, T3]);
    await beat(6_000, reported({ 1: "stopped", 2: "stopped", 3: "stopped", 4: "stopped" }));
    expect(mark()?.["running_team_ids"]).toEqual([]);
  });

  const approval = (n: number, dueMs: number): [Record<string, unknown>, Record<string, unknown>] => {
    const digest = String(n).repeat(64);
    const approval_id = `apr_${uuid(0x90 + n)}` as const;
    const origin = { owner_id: harness.OWNER, machine_id: MCH, container_id: SES, repository: "acme/web" };
    const row = { ...common, approval_id, project_id: PRJ, origin, gate: "ask", title: "足すか", material_digest: digest, state: "waiting", waiting_since: isoOf(harness.NOW), issuer: "worker", triage: "organizer", triage_until: isoOf(dueMs) } as ApprovalRow;
    return [writeRow(openApprovalCodec, { ...common, machine_id: MCH, container_id: SES, digest, approval_id, project_id: PRJ }), writeRow(approvalCodec, row)];
  };
  const waiting = { approvals_waiting: [{ container_id: SES, repository: "acme/web", digests: ["1".repeat(64), "2".repeat(64)] }] };
  const seedApprovals = (e: harness.Env) => [...approval(1, harness.NOW + 2 * MINUTE), ...approval(2, harness.NOW + 6 * MINUTE)].forEach((row) => e.table.seed("decisions", row as never));

  it("早いほうの期限が答えのないまま過ぎたら、遅いほうの期限になる", async () => {
    const { beat, mark } = await sending(seedApprovals, waiting);
    expect(mark()?.["next_triage_due_at"]).toBe(isoOf(harness.NOW + 2 * MINUTE));
    await beat(MINUTE, waiting);
    const version = mark()?.["version"];
    expect(mark()?.["next_triage_due_at"]).toBe(isoOf(harness.NOW + 2 * MINUTE));
    await beat(2 * MINUTE + 1_000, waiting);
    expect(mark()?.["next_triage_due_at"]).toBe(isoOf(harness.NOW + 6 * MINUTE));
    expect(mark()?.["version"]).toBeGreaterThan(Number(version));
  });

  it("接続が切れて期限が延びたら、つながり直した後に、切れていた分を延ばした期限になる", async () => {
    const { beat, mark } = await sending(seedApprovals, waiting);
    // 90 秒より後が、切れていた間になる
    await beat(5 * MINUTE, waiting);
    expect(mark()?.["next_triage_due_at"]).toBe(isoOf(harness.NOW + 2 * MINUTE + (5 * MINUTE - 90_000)));
  });

  it("印の形は、行の型に合う", async () => {
    const { mark } = await sending(seedApprovals, waiting);
    expect(machineMarkCodec.latest.schema.safeParse(mark()).success).toBe(true);
  });
});

// フィーチャートグル front_check も、既定の Off のままである（issues/3676/design.md の「見張りの行」）
describe("依頼と一緒に置く見張りの行", () => {
  const watchOf = ({ w }: ReturnType<typeof pc>) => w.table.row("local", { pk: PK, sk: "FRONTCHECK" });

  it("トグルが Off でも、依頼を作る書き込みと同じトランザクションで置く", async () => {
    const at = pc();
    const { transactWrite } = at.w.db;
    const written: string[][] = [];
    at.w.db.transactWrite = (items) => {
      written.push(items.map(({ key }) => String(key.sk).split("#")[0]!));
      return transactWrite(items);
    };
    await at.ask();
    expect(written.filter((kinds) => kinds.includes("FRONTCHECK"))).toEqual([expect.arrayContaining(["OPEN", "APPROVAL", "FRONTCHECK"])]);
    expect(watchOf(at)).toMatchObject({ machine_id: MCH, user_id: OWNER, purge_pending: "1", version: 1 });
    expect(frontWatchCodec.latest.schema.safeParse(watchOf(at)).success).toBe(true);
  });

  it("次の依頼は、行にある食い違いを残して版を進める", async () => {
    const at = pc();
    await at.ask();
    at.w.table.seed("local", { ...watchOf(at)!, candidates_remaining: 3 });
    const { incarnation } = watchOf(at)!;
    await at.ask(D2);
    expect(watchOf(at)).toMatchObject({ incarnation, version: 2, candidates_remaining: 3 });
  });

  it("依頼を書けなければ、見張りの行も残らない", async () => {
    const at = pc();
    at.w.table.failNext(...Array.from({ length: 12 }, () => "conflict" as const));
    await expect(at.ask()).rejects.toThrow();
    expect([at.row(), watchOf(at)]).toEqual([undefined, undefined]);
  });
});

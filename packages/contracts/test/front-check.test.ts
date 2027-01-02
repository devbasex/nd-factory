import { describe, expect, it } from "vitest";
import { withheldReasonOf } from "../src/answerable.ts";
import { countFront, FRONT_TARGETS, type FrontSeen, frontStepOf, type FrontTarget, isFrontMismatch } from "../src/front-check.ts";
import type { FrontCandidate } from "../src/rows/local/front-watches.ts";
import { TRIAGE_WINDOW_MS } from "../src/triage-window.ts";

// 照らしの決まり（docs/nd-factory/detail/decisions.md の「待ってよい長さ」「見つけた後の段」）
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2027-01-01T00:00:00.000Z");
const HEADS = ["a".repeat(40), "b".repeat(40)] as const;
const { request, talk, settled_request } = FRONT_TARGETS;

const seenOf = (reason: string, head?: string): FrontSeen => ({ ref: "c".repeat(64), session_id: "ses_01890a5d-ac96-774b-bcce-000000000001", reason, ...(head === undefined ? {} : { head }) });

/** 間隔ごとに照らし続ける。at(n) は n 回目（0 から）に見える理由 */
function rounds(target: FrontTarget, count: number, at: (round: number) => FrontSeen, before: FrontCandidate | null = null, startMs = T0): FrontCandidate {
  let held = before;
  for (let round = 0; round < count; round += 1) held = countFront(target, held, at(round), startMs + round * target.every_ms);
  return held!;
}

/** 同じ理由が続いたときに、初めて見てから食い違いと決めるまでの分。days 日のうちに決まらなければ null */
function minutesToMismatch(target: FrontTarget, reason: string, days = 31): number | null {
  let held: FrontCandidate | null = null;
  for (let ms = 0; ms <= days * 24 * HOUR; ms += target.every_ms) {
    held = countFront(target, held, seenOf(reason), T0 + ms);
    if (isFrontMismatch(held)) return ms / MINUTE;
  }
  return null;
}

describe("理由ごとの上限", () => {
  // 上限に達した回と、その次の回の続けて 2 回で決めるので、どれも上限に 5 分を足した長さになる
  it.each<[string, FrontTarget, number]>([
    ["held_butler", request, 15],
    ["held_organizer", request, 25],
    ["ci_pending", request, 180],
    ["ci_pending_own", request, 0],
    ["ci_failure", request, 120],
    ["ci_none", request, 30],
    ["head_moved", request, 30],
    ["unreadable", request, 30],
    ["unconfirmed", request, 30],
    ["settled", request, 0],
    ["not_waited", request, 0],
    ["request_missing", request, 5],
    ["undelivered", talk, 5],
    ["result_missing", talk, 5],
    ["talk_held", talk, 24 * 60],
    ["still_listed", settled_request, 0],
    ["offline", request, 60],
    ["rested", request, 24 * 60],
    ["container_stopped", request, 24 * 60],
    ["paused", request, 30 * 24 * 60],
  ])("理由 %s は、上限まで待ち、超えて続けば食い違いになる", (reason, target, minutes) => {
    expect(minutesToMismatch(target, reason)).toBe(minutes + 5);
  });

  it.each(["unregistered", "in_acceptance_test", "standby"])("理由 %s は、どれだけ続いても食い違いにしない", (reason) => {
    expect(minutesToMismatch(request, reason, 2)).toBeNull();
  });

  it("決まりに無い理由は、待ってよい長さを 0 とする", () => {
    for (const reason of ["added_later", "constructor"]) expect(minutesToMismatch(request, reason)).toBe(5);
  });

  it("待っているのが nd-factory 自身のチェックだけの承認は、2 回目の照らしで見つかる", () => {
    const now = { head_sha: HEADS[0], ci: "pending", waiting_on: "own" } as const;
    const reason = withheldReasonOf({ kind: "request", waited: true, pull: { asked_head: HEADS[0], now } });
    expect([reason, minutesToMismatch(request, String(reason))]).toEqual(["ci_pending_own", 5]);
  });
});

describe("時間の数え方", () => {
  it("PR の先頭が変われば、CI の理由を数え直す", () => {
    const moved = rounds(request, 50, (round) => seenOf("ci_pending", HEADS[round < 30 ? 0 : 1]));
    expect([moved.reason_ms, isFrontMismatch(moved)]).toEqual([19 * 5 * MINUTE, false]);
    expect(isFrontMismatch(rounds(request, 50, () => seenOf("ci_pending", HEADS[0])))).toBe(true);
  });

  it("理由が入れ替わり続けても、合計 6 時間で食い違いになる", () => {
    const swapping = (round: number) => seenOf(round % 2 === 0 ? "ci_pending" : "head_moved");
    expect(isFrontMismatch(rounds(request, 73, swapping))).toBe(false);
    expect(isFrontMismatch(rounds(request, 74, swapping))).toBe(true);
  });

  it("6 時間より長く待ってよい理由は、合計に数えない", () => {
    const held = rounds(talk, 12 * 10, () => seenOf("talk_held"));
    const next = countFront(talk, held, seenOf("undelivered"), T0 + 10 * HOUR);
    expect([next.total_ms, next.over_rounds]).toEqual([0, 0]);
  });

  it.each(["offline", "rested", "container_stopped", "paused"])("%s の間はほかの理由の時間を進めず、戻ったら続きから数える", (holding) => {
    const before = rounds(request, 5, () => seenOf("ci_none"));
    const held = rounds(request, 10, () => seenOf(holding), before, T0 + 25 * MINUTE);
    const back = countFront(request, held, seenOf("ci_none"), T0 + 75 * MINUTE);
    expect([back.reason_ms, back.total_ms, back.resumes]).toEqual([20 * MINUTE, 20 * MINUTE, undefined]);
    // 別の理由で戻れば、初めから数える
    expect(countFront(request, held, seenOf("ci_failure"), T0 + 75 * MINUTE).reason_ms).toBe(0);
  });

  it("照らせなかった間は、間隔の 2 倍までしか数えない", () => {
    const first = rounds(request, 1, () => seenOf("ci_none"));
    expect(countFront(request, first, seenOf("ci_none"), T0 + 5 * HOUR).reason_ms).toBe(10 * MINUTE);
  });
});

describe("見つけた後の段", () => {
  const found = (target: FrontTarget, reason: string) => rounds(target, 2, () => seenOf(reason));
  const NOW = T0 + 5 * MINUTE;

  it("食い違いと決めるまでは、何もしない", () => {
    expect(frontStepOf(request, rounds(request, 1, () => seenOf("ci_pending_own")), T0)).toBeNull();
  });

  it("2 回まで自動で直し、それでも食い違えば頼む。直しの無い理由は、すぐ頼む", () => {
    const mismatch = found(request, "ci_pending_own");
    expect([0, 1, 2].map((fixes) => frontStepOf(request, { ...mismatch, fixes }, NOW))).toEqual([{ kind: "fix", fix: "pull" }, { kind: "fix", fix: "pull" }, { kind: "ask" }]);
    expect(frontStepOf(request, found(request, "settled"), NOW)).toEqual({ kind: "ask" });
  });

  it("渡した後の文は結果だけを、済んだ依頼は一覧の読み直しだけを求める", () => {
    expect(frontStepOf(talk, rounds(talk, 3, () => seenOf("result_missing")), NOW)).toEqual({ kind: "fix", fix: "result" });
    expect(frontStepOf(settled_request, found(settled_request, "still_listed"), NOW)).toEqual({ kind: "fix", fix: "waiting" });
  });

  it.each(["butler", "organizer"] as const)("%s に頼んだら、捌く期限が過ぎるまで待ち、過ぎたら持ち主に 1 回だけ知らせる", (to) => {
    const asked = { ...found(request, "settled"), asked: { at: new Date(T0).toISOString(), to } };
    expect(frontStepOf(request, asked, T0 + TRIAGE_WINDOW_MS[to] - 1)).toBeNull();
    expect(frontStepOf(request, asked, T0 + TRIAGE_WINDOW_MS[to])).toEqual({ kind: "notice" });
    expect(frontStepOf(request, { ...asked, noticed_at: asked.asked.at }, T0 + HOUR)).toBeNull();
  });

  it("同じ食い違いが続く間は頼んだ印と直した回数を残し、別の理由になったら消す", () => {
    const asked = { at: new Date(T0).toISOString(), to: "butler" as const };
    const held = { ...found(request, "settled"), fixes: 2, asked };
    expect(countFront(request, held, seenOf("settled"), NOW)).toMatchObject({ fixes: 2, asked });
    const other = countFront(request, held, seenOf("ci_none"), NOW);
    expect([other.fixes, other.asked]).toEqual([0, undefined]);
  });
});

// 現状固定（#4232）。期待値は countFront を分ける前の出力である
describe("数え直しと持ち越しの現状", () => {
  const AT = new Date(T0).toISOString();
  const NEXT = T0 + 5 * MINUTE;
  const { reason: _reason, ...ident } = { target: "request", ...seenOf("settled") };
  const marks = { restarted_at: AT, asked: { at: AT, to: "butler" as const }, noticed_at: AT };
  const held = (reason: string, over: Partial<FrontCandidate> = {}): FrontCandidate => ({ ...ident, reason, first_seen_at: AT, counted_at: AT, reason_ms: 10 * MINUTE, total_ms: 20 * MINUTE, over_rounds: 1, fixes: 2, ...marks, ...over });
  const kept = { ...ident, first_seen_at: AT, counted_at: new Date(NEXT).toISOString() };

  it.each<[string, FrontCandidate | null, FrontSeen, object]>([
    ["初めて見た、すぐ食い違いになる理由", null, seenOf("settled", HEADS[0]), { first_seen_at: kept.counted_at, reason: "settled", head: HEADS[0], reason_ms: 0, total_ms: 0, over_rounds: 1, fixes: 0 }],
    ["初めて見た、待ってよい理由", null, seenOf("ci_failure"), { first_seen_at: kept.counted_at, reason: "ci_failure", reason_ms: 0, total_ms: 0, over_rounds: 0, fixes: 0 }],
    ["同じ理由の続き", held("ci_failure"), seenOf("ci_failure"), { reason: "ci_failure", reason_ms: 15 * MINUTE, total_ms: 25 * MINUTE, over_rounds: 0, fixes: 2, ...marks }],
    ["別の理由", held("ci_failure"), seenOf("ci_none"), { reason: "ci_none", reason_ms: 0, total_ms: 25 * MINUTE, over_rounds: 0, fixes: 0 }],
    ["PR の先頭が変わった", held("ci_failure", { head: HEADS[0] }), seenOf("ci_failure", HEADS[1]), { reason: "ci_failure", head: HEADS[1], reason_ms: 0, total_ms: 25 * MINUTE, over_rounds: 0, fixes: 0 }],
    ["PR の先頭が分からない回", held("ci_failure", { head: HEADS[0] }), seenOf("ci_failure"), { reason: "ci_failure", head: HEADS[0], reason_ms: 15 * MINUTE, total_ms: 25 * MINUTE, over_rounds: 0, fixes: 2, ...marks }],
    ["入れ替わりの合計が上限を超えた別の理由", held("ci_failure", { total_ms: 6 * HOUR }), seenOf("ci_none"), { reason: "ci_none", reason_ms: 0, total_ms: 6 * HOUR + 5 * MINUTE, over_rounds: 2, fixes: 2, ...marks }],
    ["止まった", held("ci_failure"), seenOf("offline"), { reason: "offline", reason_ms: 0, total_ms: 20 * MINUTE, resumes: { reason: "ci_failure", reason_ms: 10 * MINUTE }, over_rounds: 0, fixes: 2, ...marks }],
    ["止まり続けている", held("offline", { resumes: { reason: "ci_failure", reason_ms: MINUTE } }), seenOf("offline"), { reason: "offline", reason_ms: 15 * MINUTE, total_ms: 20 * MINUTE, resumes: { reason: "ci_failure", reason_ms: MINUTE }, over_rounds: 0, fixes: 2, ...marks }],
    ["初めから止まっていて、続きが無い", held("offline"), seenOf("rested"), { reason: "rested", reason_ms: 0, total_ms: 20 * MINUTE, over_rounds: 0, fixes: 2, ...marks }],
    ["動き出して、前の理由に戻った", held("offline", { resumes: { reason: "ci_failure", reason_ms: MINUTE } }), seenOf("ci_failure"), { reason: "ci_failure", reason_ms: MINUTE, total_ms: 20 * MINUTE, over_rounds: 0, fixes: 2, ...marks }],
    ["動き出して、別の理由になった", held("offline", { resumes: { reason: "ci_failure", reason_ms: MINUTE } }), seenOf("ci_none"), { reason: "ci_none", reason_ms: 0, total_ms: 20 * MINUTE, over_rounds: 0, fixes: 0 }],
  ])("%s", (_name, before, seen, expected) => {
    expect(countFront(request, before, seen, NEXT)).toStrictEqual({ ...kept, ...expected });
  });
});

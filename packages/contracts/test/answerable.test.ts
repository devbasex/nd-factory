import { describe, expect, it } from "vitest";
import { isAnswerable, type PullNow, type Waiting, type WithheldReason, withheldReasonOf } from "../src/answerable.ts";

// 人が今答えればそのまま進むものか（docs/nd-factory/detail/decisions.md の「人が今答えられるものだけを出す」）

const HEAD = "54f8d991aa0123456789abcdef0123456789abcd";
const request = (asked_head: string | null, now: Partial<PullNow> | null) => isAnswerable({ kind: "request", waited: true, pull: { asked_head, now: now === null ? null : { head_sha: HEAD, ci: "success", ...now } } });
const stopped = (over: Partial<{ step: string | null; waits: string[]; settled: boolean; handed: boolean }>) => isAnswerable({ kind: "stopped", step: null, waits: [], settled: false, ...over });

describe("承認・質問の依頼", () => {
  it("PR を持たない依頼（質問・リリースの確認）は答えられる", () => {
    expect(isAnswerable({ kind: "request", waited: true, pull: null })).toBe(true);
  });

  it("依頼を出した実行がもう待っていない依頼は、PR の今の値によらず答えられない（#1181）", () => {
    expect(isAnswerable({ kind: "request", waited: false, pull: null })).toBe(false);
    expect(isAnswerable({ kind: "request", waited: false, pull: { asked_head: HEAD, now: { head_sha: HEAD, ci: "success" } } })).toBe(false);
  });

  it("オーガナイザーが先に捌いている依頼は、PR の今の値によらず答えられない（#1385）", () => {
    expect(isAnswerable({ kind: "request", waited: true, held: true, pull: null })).toBe(false);
    expect(isAnswerable({ kind: "request", waited: true, held: true, pull: { asked_head: HEAD, now: { head_sha: HEAD, ci: "success" } } })).toBe(false);
    expect(isAnswerable({ kind: "request", waited: true, held: false, pull: null })).toBe(true);
  });

  it.each([
    ["全桁が同じ", HEAD],
    ["NDF の短い SHA が今の先頭の頭と同じ", "54f8d991"],
    ["大文字と前後の空白", " 54F8D991 "],
  ])("PR の今の先頭が資料の先頭と同じで、CI が success なら答えられる: %s", (_name, asked) => {
    expect(request(asked, {})).toBe(true);
  });

  it.each([
    ["先頭が違う", "0123abcd", {}],
    ["資料の先頭が SHA の形でない", "main", {}],
    ["資料の先頭が短すぎる", "54f8", {}],
    ["CI が動いている", HEAD, { ci: "pending" as const }],
    ["CI が落ちた", HEAD, { ci: "failure" as const }],
    ["CI が無い", HEAD, { ci: "none" as const }],
    ["PR を読めない", HEAD, null],
  ])("答えられない: %s", (_name, asked, now) => {
    expect(request(asked, now)).toBe(false);
  });

  it("資料が先頭を持たなければ、CI だけで決める", () => {
    expect(request(null, {})).toBe(true);
    expect(request(null, { ci: "pending" })).toBe(false);
  });
});

describe("止まった実行", () => {
  it("人が手を打てる失敗は答えられる", () => {
    expect(stopped({ step: "build", waits: ["auth"] })).toBe(true);
  });

  it.each([
    ["Issue が閉じたか PR がマージされた", { settled: true }],
    ["他のマシンが受け持つ", { step: "claim" }],
    ["先に終わるべき Issue を待つだけ", { waits: ["blocked_by"] }],
    ["他のマシンの受け持ちを待つ", { waits: ["other_machine"] }],
    ["会話へ自動で対処を頼み、会話が受け持っている（#1084）", { handed: true }],
  ])("人が打てる手を持たない止まりは答えられない: %s", (_name, over) => {
    expect(stopped(over)).toBe(false);
  });
});

describe("出さない理由（withheldReasonOf）", () => {
  const asking = (over: Partial<Extract<Waiting, { kind: "request" }>>): Waiting => ({ kind: "request", waited: true, pull: null, ...over });
  const withPull = (now: Partial<PullNow> | null, asked_head: string | null = HEAD) => asking({ pull: { asked_head, now: now === null ? null : { head_sha: HEAD, ci: "success", ...now } } });
  const halted = (over: Partial<Extract<Waiting, { kind: "stopped" }>>): Waiting => ({ kind: "stopped", step: "build", waits: [], settled: false, ...over });

  it.each<[string, Waiting, WithheldReason | null]>([
    ["PR を持たず、待っている依頼", asking({}), null],
    ["先頭が同じで、CI が通った依頼", withPull({}), null],
    ["答え済みか取り消した依頼", asking({ settled: true }), "settled"],
    ["依頼を出した側を確かめられない", asking({ unconfirmed: true }), "unconfirmed"],
    ["リポジトリの登録を待たせている", asking({ unregistered: true }), "unregistered"],
    ["出した実行がもう待っていない", asking({ waited: false }), "not_waited"],
    ["捌く者が先に捌いている", asking({ held: true }), "held"],
    ["受け入れテストの詳細で答える", asking({ in_acceptance_test: true }), "in_acceptance_test"],
    ["PR を読めない", withPull(null), "unreadable"],
    ["ほかのチェックが動いている", withPull({ ci: "pending", waiting_on: "others" }), "ci_pending"],
    ["CI が待ちで、何を待っているか分からない", withPull({ ci: "pending" }), "ci_pending"],
    ["CI が待ちと読まれたが、待っているのは承認のチェックだけ（#3671）", withPull({ ci: "pending", waiting_on: "own" }), "ci_pending_own"],
    ["承認のチェックだけを待ち、CI は通ったと読めた", withPull({ waiting_on: "own" }), null],
    ["チェックが落ちた", withPull({ ci: "failure" }), "ci_failure"],
    ["チェックが 1 つも無い", withPull({ ci: "none", waiting_on: "own" }), "ci_none"],
    ["先頭が資料と違う", withPull({}, "0123abcd"), "head_moved"],
    ["人が手を打てる失敗", halted({}), null],
    ["受け持つ者がいる失敗", halted({ handed: true }), "handed"],
    ["済んだ失敗", halted({ settled: true }), "settled"],
    ["先に終わるべき Issue を待つ", halted({ waits: ["auth", "blocked_by"] }), "blocked_by"],
    ["他のマシンの受け持ちを待つ", halted({ waits: ["other_machine"] }), "other_machine"],
    ["他のマシンが受け持つ工程で止まった", halted({ step: "claim" }), "other_machine"],
  ])("%s", (_name, waiting, reason) => {
    expect(withheldReasonOf(waiting)).toBe(reason);
    expect(isAnswerable(waiting)).toBe(reason === null);
  });

  it("当たる理由が複数あれば、PR の値より、依頼を出した側の理由を返す", () => {
    expect(withheldReasonOf(asking({ waited: false, held: true, pull: { asked_head: HEAD, now: null } }))).toBe("not_waited");
    expect(withheldReasonOf(asking({ held: true, pull: { asked_head: HEAD, now: null } }))).toBe("held");
  });
});

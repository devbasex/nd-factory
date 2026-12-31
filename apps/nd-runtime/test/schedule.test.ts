import { RUNTIME_LOG_PC_REQUESTS } from "@nd-factory/contracts/runtime-log";
import { describe, expect, it } from "vitest";
import { nextSend, pickBatch, type SendView } from "../src/run.ts";
import type { RequestKind } from "../src/schedule.ts";

// 何を送るかの選び方。時計と状態だけを受ける関数なので、規則を 1 行ずつ確かめる

const T0 = 1_000_000;
const sec = (n: number): number => n * 1000;

/** 直前のハートビートが 0 秒、今が `nowSec` 秒。ほかは何も起きていない状態 */
function view(over: Partial<SendView> = {}): SendView {
  return {
    lastRequestAtMs: T0,
    lastRequestKind: "heartbeat",
    lastHeartbeatAtMs: T0,
    blockedUntilMs: 0,
    backoffs: new Map(),
    chunksBlockedUntilMs: 0,
    paused: false,
    wsConnected: true,
    wsRetryAtMs: null,
    hasPending: false,
    roundRemaining: false,
    wakePending: false,
    unreported: false,
    heartbeatReading: false,
    heartbeatHurried: false,
    inputsDue: false,
    resultsDue: false,
    answersDue: false,
    answerResultsDue: false,
    triagesDue: false,
    secretPlansDue: false,
    sessionInstructionsDue: false,
    sessionReportsDue: false,
    sessionSecretsDue: false,
    cloudTokensDue: false,
    sessionHandoffDue: false,
    sessionHandoffsDue: false,
    consultationDiffsDue: false,
    authLoginsDue: false,
    authReportsDue: false,
    secretScansDue: false,
    secretScanResultsDue: false,
    secretTransfersDue: false,
    secretDeliveriesDue: false,
    approvalDue: false,
    runtimeUpdateDue: false,
    settingsDue: false,
    settingsAsked: false,
    resumesDue: false,
    runTalkDue: false,
    settingChangesDue: false,
    settingResultsDue: false,
    intervalMs: sec(60),
    lastRoundAtMs: T0,
    ...over,
  };
}

describe("nextSend", () => {
  it("上限の延長の待ちと結果は、会話を送らない設定でも、ほかのどれよりも先にハートビートで送る", () => {
    const over = { contextExtensionsDue: true, answerResultsDue: true, answersDue: true, inputsDue: true, hasPending: true };
    for (const paused of [false, true]) expect(nextSend(view({ ...over, paused }), T0 + sec(2)).kind).toBe("heartbeat");
    expect(nextSend(view({ ...over, contextExtensionsDue: false }), T0 + sec(2)).kind).toBe("answer_results");
  });

  it("フロントからの入力は、会話のチャンクと量の上限の待ちより先に、結果から送る。70 秒を過ぎたハートビートと一時停止の間は先に送らない", () => {
    const busy = { inputsDue: true, hasPending: true, lastRoundAtMs: T0 - sec(100), chunksBlockedUntilMs: T0 + sec(30) };
    expect(nextSend(view({ ...busy, resultsDue: true }), T0 + sec(2)).kind).toBe("results");
    expect(nextSend(view({ ...busy, inputsDue: false, approvalDue: true }), T0 + sec(2)).kind).toBe("approval");
    expect(nextSend(view(busy), T0 + sec(2)).kind).toBe("inputs");
    expect(nextSend(view(busy), T0 + sec(1)).kind).toBe("wait");
    expect(nextSend(view(busy), T0 + sec(70)).kind).toBe("heartbeat");
    expect(nextSend(view({ ...busy, paused: true }), T0 + sec(2)).kind).toBe("wait");
  });

  it("ndf設定は、会話を送らない間も会話より先に送る。フロントが場所を開いたら、どこかを受けるためにハートビートを先に送る", () => {
    for (const over of [{ paused: true }, { hasPending: true, wakePending: true }]) {
      expect(nextSend(view({ ...over, settingsDue: true }), T0 + sec(2)).kind).toBe("settings");
      expect(nextSend(view({ ...over, settingsDue: true, settingsAsked: true }), T0 + sec(2)).kind).toBe("heartbeat");
      // フロントで変えた値は、読み取りより先に、終わった結果から送る
      const changes = { ...over, settingsDue: true, settingsAsked: true, settingChangesDue: true };
      expect(nextSend(view(changes), T0 + sec(2)).kind).toBe("setting_changes");
      expect(nextSend(view({ ...changes, settingResultsDue: true }), T0 + sec(2)).kind).toBe("setting_results");
      expect(nextSend(view({ ...over, settingsDue: true }), T0 + sec(70)).kind).toBe("heartbeat");
    }
  });

  it("エディターを開く指示とセッションのコンテナの指示は、ほかの送るものが溜まっていても、2 秒を空けずに次の 1 本で受け取る", () => {
    const busy = { answerResultsDue: true, triagesDue: true, sessionReportsDue: true, sessionSecretsDue: true, cloudTokensDue: true, sessionHandoffDue: true, approvalDue: true, hasPending: true, inputsDue: true, wsConnected: false, wsRetryAtMs: T0 };
    for (const at of [T0, T0 + 1, T0 + sec(2), T0 + sec(70)]) {
      expect(nextSend(view({ ...busy, sessionInstructionsDue: true }), at)).toEqual({ kind: "session_instructions", atMs: at });
      expect(nextSend(view({ sessionInstructionsDue: true, paused: true }), at).kind).toBe("session_instructions");
    }
    // 受け取った後の 1 本は、2 秒を空ける
    expect(nextSend(view({ ...busy, lastRequestKind: "session_instructions" }), T0 + 1_999)).toEqual({ kind: "wait", atMs: T0 + 2_000 });
  });

  it("エディターを開く指示の受け取りは、上限の延長のハートビートの次にし、つながらない・429・その種類の失敗で待たせている間は待つ", () => {
    const due = { sessionInstructionsDue: true, answersDue: true };
    expect(nextSend(view({ ...due, contextExtensionsDue: true }), T0 + 1)).toEqual({ kind: "wait", atMs: T0 + 2_000 });
    expect(nextSend(view({ ...due, contextExtensionsDue: true }), T0 + sec(2)).kind).toBe("heartbeat");
    expect(nextSend(view({ ...due, blockedUntilMs: T0 + sec(30) }), T0 + sec(5))).toEqual({ kind: "wait", atMs: T0 + sec(30) });
    const backoffs = new Map([["session_instructions" as const, { untilMs: T0 + sec(8), delayMs: sec(4) }]]);
    expect(nextSend(view({ ...due, backoffs }), T0 + sec(5)).kind).toBe("answers");
    expect(nextSend(view({ ...due, backoffs }), T0 + sec(8)).kind).toBe("session_instructions");
  });

  it("承認への答えの結果・答え、セッションのコンテナの知らせ、承認資料の順に、会話より先に送る。会話を送らない間も送り、70 秒を過ぎたハートビートには譲る", () => {
    for (const over of [{ paused: true }, { hasPending: true, inputsDue: true }]) {
      const all = { ...over, answerResultsDue: true, answersDue: true, sessionReportsDue: true, approvalDue: true };
      const answersDone = { ...all, answerResultsDue: false, answersDue: false };
      expect(nextSend(view(all), T0 + sec(2)).kind).toBe("answer_results");
      expect(nextSend(view({ ...all, answerResultsDue: false }), T0 + sec(2)).kind).toBe("answers");
      expect(nextSend(view(answersDone), T0 + sec(2)).kind).toBe("session_reports");
      expect(nextSend(view({ ...answersDone, sessionReportsDue: false }), T0 + sec(2)).kind).toBe("approval");
      expect(nextSend(view(all), T0 + sec(70)).kind).toBe("heartbeat");
    }
  });

  it("始める途中のセッションのシークレットは、知らせの後に受け取る", () => {
    const all = { paused: true, sessionReportsDue: true, sessionSecretsDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("session_reports");
    expect(nextSend(view({ ...all, sessionReportsDue: false }), T0 + sec(2)).kind).toBe("session_secrets");
  });

  it("クラウドの証明は、シークレットの後、引継ぎ文書より先に受け取る", () => {
    const all = { paused: true, sessionSecretsDue: true, cloudTokensDue: true, sessionHandoffDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("session_secrets");
    expect(nextSend(view({ ...all, sessionSecretsDue: false }), T0 + sec(2)).kind).toBe("cloud_tokens");
  });

  it("引継ぎ文書の受け取りは、クラウドの証明の後、ミッションの証明より先にする", () => {
    const all = { paused: true, cloudTokensDue: true, sessionHandoffDue: true, missionTokensDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("cloud_tokens");
    expect(nextSend(view({ ...all, cloudTokensDue: false }), T0 + sec(2)).kind).toBe("session_handoff");
  });

  it("引継ぎ文書の写しは、人の待つものの後に送り、会話のチャンクより先に送る", () => {
    const all = { hasPending: true, settingsDue: true, sessionHandoffsDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("settings");
    expect(nextSend(view({ ...all, settingsDue: false }), T0 + sec(2)).kind).toBe("session_handoffs");
  });

  it("受け入れテストの一覧は、引継ぎ文書の写しの後に送り、会話を送らない設定でも送る", () => {
    const all = { paused: true, sessionHandoffsDue: true, acceptanceTestsDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("session_handoffs");
    expect(nextSend(view({ ...all, sessionHandoffsDue: false }), T0 + sec(2)).kind).toBe("acceptance_tests");
  });

  it("相談の差分は、ndf設定の読み取りの後、引継ぎ文書の写しと会話のチャンクより先に送る", () => {
    const all = { hasPending: true, settingsDue: true, consultationDiffsDue: true, sessionHandoffsDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("settings");
    expect(nextSend(view({ ...all, settingsDue: false }), T0 + sec(2)).kind).toBe("consultation_diffs");
    expect(nextSend(view({ ...all, settingsDue: false, consultationDiffsDue: false }), T0 + sec(2)).kind).toBe("session_handoffs");
  });

  it("NDF の認証の知らせ・ログインは、セッションのコンテナの後、承認資料の前に、会話より先に送る", () => {
    const all = { hasPending: true, sessionInstructionsDue: true, authReportsDue: true, authLoginsDue: true, approvalDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("session_instructions");
    expect(nextSend(view({ ...all, sessionInstructionsDue: false }), T0 + sec(2)).kind).toBe("auth_reports");
    // 新しい版の受け取りは、人の待つものの後。一時停止の間も送る
    expect(nextSend(view({ approvalDue: true, runtimeUpdateDue: true }), T0 + sec(2)).kind).toBe("approval");
    expect(nextSend(view({ paused: true, runtimeUpdateDue: true }), T0 + sec(2)).kind).toBe("runtime_update");
    expect(nextSend(view({ ...all, sessionInstructionsDue: false, authReportsDue: false }), T0 + sec(2)).kind).toBe("auth_logins");
    expect(nextSend(view({ ...all, sessionInstructionsDue: false, authReportsDue: false, authLoginsDue: false }), T0 + sec(2)).kind).toBe("approval");
  });

  it("PC の認証情報の候補は、NDF の認証のログインの後、承認資料の前に、会話より先に返し、依頼を受け取る", () => {
    const all = { hasPending: true, authLoginsDue: true, secretScanResultsDue: true, secretScansDue: true, approvalDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("auth_logins");
    expect(nextSend(view({ ...all, authLoginsDue: false }), T0 + sec(2)).kind).toBe("secret_scan_results");
    expect(nextSend(view({ ...all, authLoginsDue: false, secretScanResultsDue: false }), T0 + sec(2)).kind).toBe("secret_scans");
    expect(nextSend(view({ ...all, authLoginsDue: false, secretScanResultsDue: false, secretScansDue: false }), T0 + sec(2)).kind).toBe("approval");
  });

  it("PC から転送の値は、探した候補の後、承認資料の前に送り、確定を受け取る", () => {
    const all = { hasPending: true, secretScansDue: true, secretDeliveriesDue: true, secretTransfersDue: true, approvalDue: true };
    expect(nextSend(view(all), T0 + sec(2)).kind).toBe("secret_scans");
    expect(nextSend(view({ ...all, secretScansDue: false }), T0 + sec(2)).kind).toBe("secret_deliveries");
    expect(nextSend(view({ ...all, secretScansDue: false, secretDeliveriesDue: false }), T0 + sec(2)).kind).toBe("secret_transfers");
    expect(nextSend(view({ ...all, secretScansDue: false, secretDeliveriesDue: false, secretTransfersDue: false }), T0 + sec(2)).kind).toBe("approval");
  });

  it("送れなかった種類だけを待たせ、ほかの種類・会話・ハートビートを先に送る。待ちが終われば元の順に戻る", () => {
    const until = (kind: SendView["lastRequestKind"], second: number): SendView["backoffs"] => new Map([[kind, { untilMs: T0 + sec(second), delayMs: sec(second) }]]);
    const all = { hasPending: true, lastRoundAtMs: T0 - sec(100), sessionReportsDue: true, settingsDue: true };
    expect(nextSend(view({ ...all, backoffs: until("session_reports", 30) }), T0 + sec(2)).kind).toBe("settings");
    const blocked = { ...all, sessionReportsDue: false, backoffs: until("settings", 30) };
    expect(nextSend(view(blocked), T0 + sec(2)).kind).toBe("chunk");
    expect(nextSend(view(blocked), T0 + sec(30)).kind).toBe("settings");
    expect(nextSend(view({ settingsDue: true, backoffs: until("settings", 30) }), T0 + sec(2))).toEqual({ kind: "wait", atMs: T0 + sec(30) });
    // ハートビートとチャンクが通らないときも、互いを止めない。待ちの終わりは、いつも今より後
    expect(nextSend(view({ ...all, backoffs: until("heartbeat", 100) }), T0 + sec(80)).kind).toBe("session_reports");
    expect(nextSend(view({ hasPending: true, backoffs: until("chunk", 100) }), T0 + sec(60)).kind).toBe("heartbeat");
    expect(nextSend(view({ hasPending: true, unreported: true, backoffs: until("chunk", 100) }), T0 + sec(2)).kind).toBe("heartbeat");
    expect(nextSend(view({ paused: true, backoffs: until("heartbeat", 100) }), T0 + sec(80))).toEqual({ kind: "wait", atMs: T0 + sec(100) });
  });

  it("前の要求から 2 秒たっていなければ、2 秒たつまで待つ", () => {
    expect(nextSend(view({ intervalMs: sec(2), lastRoundAtMs: T0 - sec(10) }), T0 + 1_999)).toEqual({ kind: "wait", atMs: T0 + 2_000 });
    expect(nextSend(view({ intervalMs: sec(2), lastRoundAtMs: T0 - sec(10) }), T0 + 2_000).kind).toBe("chunk");
  });

  it("60 秒でハートビート。59 秒では送らない", () => {
    expect(nextSend(view(), T0 + sec(59)).kind).toBe("wait");
    expect(nextSend(view(), T0 + sec(60))).toEqual({ kind: "heartbeat", atMs: T0 + sec(60) });
  });

  it("まだハートビートを送っていなければ、すぐ送る", () => {
    expect(nextSend(view({ lastRequestAtMs: null, lastHeartbeatAtMs: null, lastRoundAtMs: null }), T0).kind).toBe("heartbeat");
  });

  it("新しいバイト列か変わった status があれば、間隔が来たときに chunk", () => {
    const v = view({ intervalMs: sec(2), lastRequestKind: "chunk", hasPending: true, lastRoundAtMs: T0 });
    expect(nextSend(v, T0 + sec(1)).kind).toBe("wait");
    expect(nextSend(v, T0 + sec(2)).kind).toBe("chunk");
  });

  it("間隔が 60 秒なら、前の回から 60 秒で次の回を始める。59 秒では待つ", () => {
    const v = view({ lastHeartbeatAtMs: T0 + sec(30), lastRequestAtMs: T0 + sec(30), lastRoundAtMs: T0, hasPending: true });
    expect(nextSend(v, T0 + sec(59)).kind).toBe("wait");
    expect(nextSend(v, T0 + sec(60)).kind).toBe("chunk");
  });

  it("送っていないバイト列がある間は、ハートビートを 70 秒まで後に回す", () => {
    const v = view({ hasPending: true, lastRoundAtMs: T0 + sec(30) });
    expect(nextSend(v, T0 + sec(60)).kind).toBe("wait");
    expect(nextSend(v, T0 + sec(69)).kind).toBe("wait");
    expect(nextSend(v, T0 + sec(70)).kind).toBe("heartbeat");
    // 待ちの終わりは、70 秒（60 秒ではない）
    expect(nextSend(v, T0 + sec(60))).toEqual({ kind: "wait", atMs: T0 + sec(70) });
  });

  it("送っていないバイト列が無ければ 60 秒でハートビート。変わった status があるだけでも後に回す", () => {
    expect(nextSend(view({ hasPending: false }), T0 + sec(60)).kind).toBe("heartbeat");
    expect(nextSend(view({ hasPending: true, lastRoundAtMs: T0 + sec(50) }), T0 + sec(60)).kind).toBe("wait");
  });

  it("60 秒の回にたまった分のうち 1 本に載らなかった分を、2 秒ずつ続けて送る", () => {
    let v = view({ lastRequestKind: "chunk", roundRemaining: true, hasPending: true, lastRequestAtMs: T0 + sec(60), lastHeartbeatAtMs: T0, lastRoundAtMs: T0 + sec(60) });
    let at = T0 + sec(60);
    const times: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      expect(nextSend(v, at + 1_999).kind).toBe("wait");
      at += 2_000;
      expect(nextSend(v, at).kind).toBe("chunk");
      times.push(at);
      v = { ...v, lastRequestAtMs: at };
    }
    expect(times.map((time, i) => (i === 0 ? 2_000 : time - (times[i - 1] ?? 0)))).toEqual([2_000, 2_000, 2_000]);
  });

  it("残りが無くなれば、続けて送らない", () => {
    const v = view({ lastRequestKind: "chunk", roundRemaining: false, hasPending: false, lastRequestAtMs: T0 + sec(60), lastRoundAtMs: T0 + sec(60), lastHeartbeatAtMs: T0 + sec(30) });
    expect(nextSend(v, T0 + sec(62)).kind).toBe("wait");
  });

  it("wake の後は、前の要求から 2 秒たてば送る。バイト列があれば chunk、無ければ heartbeat", () => {
    const base = view({ wakePending: true, lastRoundAtMs: T0, lastRequestAtMs: T0 + sec(10) });
    expect(nextSend({ ...base, hasPending: true }, T0 + sec(11)).kind).toBe("wait");
    expect(nextSend({ ...base, hasPending: true }, T0 + sec(12)).kind).toBe("chunk");
    expect(nextSend({ ...base, hasPending: false }, T0 + sec(12)).kind).toBe("heartbeat");
  });

  it("手元の様子を裏で読む間は、どの理由のハートビートも選ばず、会話の回と、ほかの種類を送る。読み終えたら送る", () => {
    const reading = view({ heartbeatReading: true, unreported: true, wakePending: true, settingsAsked: true, intervalMs: sec(2) });
    expect(nextSend(reading, T0 + sec(2)).kind).toBe("chunk");
    expect(nextSend(reading, T0 + sec(90)).kind).toBe("chunk");
    expect(nextSend({ ...reading, answersDue: true }, T0 + sec(2)).kind).toBe("answers");
    expect(nextSend({ ...reading, paused: true }, T0 + sec(90)).kind).toBe("wait");
    expect(nextSend({ ...reading, heartbeatReading: false }, T0 + sec(2)).kind).toBe("heartbeat");
  });

  it("早めに送るハートビートの理由が続いても、ハートビートの後に期限の来た会話の回を先に始める。PC が休む前のハートビートは待たせない", () => {
    const beaten = view({ unreported: true, intervalMs: sec(2), lastHeartbeatAtMs: T0, lastRoundAtMs: T0 - sec(1) });
    expect(nextSend(beaten, T0 + sec(2)).kind).toBe("chunk");
    expect(nextSend({ ...beaten, wakePending: true }, T0 + sec(2)).kind).toBe("chunk");
    expect(nextSend({ ...beaten, heartbeatHurried: true }, T0 + sec(2)).kind).toBe("heartbeat");
    // 回の読み取りが間隔より長くても、次はハートビートの番になる
    expect(nextSend({ ...beaten, lastRoundAtMs: T0 + sec(2) }, T0 + sec(9)).kind).toBe("heartbeat");
  });

  it("新しいセッションファイルを見つけたら、前のハートビートから 60 秒たっていなくても次の要求がハートビート", () => {
    const v = view({ unreported: true });
    expect(nextSend(v, T0 + sec(2)).kind).toBe("heartbeat");
    expect(nextSend(view(), T0 + sec(2)).kind).toBe("wait");
  });

  it("WebSocket が切れている間は、間隔の値が渡される（呼ぶ側が 15 秒の上限を掛ける）。つなぎ直しの待ちが過ぎれば connect", () => {
    const down = view({ wsConnected: false, wsRetryAtMs: T0 + sec(5), intervalMs: sec(15), lastRoundAtMs: T0, hasPending: true });
    expect(nextSend(down, T0 + sec(4)).kind).toBe("wait");
    expect(nextSend(down, T0 + sec(5))).toEqual({ kind: "connect", atMs: T0 + sec(5) });
    // 15 秒で次の回
    expect(nextSend({ ...down, wsRetryAtMs: null }, T0 + sec(15)).kind).toBe("chunk");
  });

  it("connect も 2 秒の間を空ける（前の要求から 2 秒たっていなければ待つ）", () => {
    const v = view({ wsConnected: false, wsRetryAtMs: T0 });
    expect(nextSend(v, T0 + 1_500)).toEqual({ kind: "wait", atMs: T0 + 2_000 });
    expect(nextSend(v, T0 + 2_000).kind).toBe("connect");
  });

  it("接続中（つなぎ直しの待ちが無限）は connect を選ばない", () => {
    const v = view({ wsConnected: false, wsRetryAtMs: Number.POSITIVE_INFINITY });
    expect(nextSend(v, T0 + sec(30)).kind).toBe("wait");
  });

  it("429 request_limit の待ちの間はハートビートも wait。待ちの終わりちょうどで送る", () => {
    const v = view({ blockedUntilMs: T0 + sec(100), lastHeartbeatAtMs: T0 });
    expect(nextSend(v, T0 + sec(99))).toEqual({ kind: "wait", atMs: T0 + sec(100) });
    expect(nextSend(v, T0 + sec(100)).kind).toBe("heartbeat");
  });

  it("429 storage_limit の待ちの間は、ハートビートだけを選び、チャンクは選ばない", () => {
    const v = view({ chunksBlockedUntilMs: T0 + sec(100), hasPending: true, lastRoundAtMs: T0 - sec(100), intervalMs: sec(2) });
    expect(nextSend(v, T0 + sec(10))).toEqual({ kind: "wait", atMs: T0 + sec(60) });
    expect(nextSend(v, T0 + sec(60)).kind).toBe("heartbeat");
    expect(nextSend({ ...v, lastHeartbeatAtMs: T0 + sec(60), lastRequestAtMs: T0 + sec(60) }, T0 + sec(99)).kind).toBe("wait");
    expect(nextSend({ ...v, lastHeartbeatAtMs: T0 + sec(60), lastRequestAtMs: T0 + sec(60) }, T0 + sec(100)).kind).toBe("chunk");
  });

  it("一時停止の間は chunk と connect を選ばず、60 秒でハートビート", () => {
    const v = view({ paused: true, hasPending: true, wsConnected: false, wsRetryAtMs: T0, intervalMs: sec(2), lastRoundAtMs: T0 - sec(100), wakePending: true });
    expect(nextSend(v, T0 + sec(30)).kind).toBe("wait");
    expect(nextSend(v, T0 + sec(60)).kind).toBe("heartbeat");
  });
});

describe("pickBatch", () => {
  const chunk = (key: string, over: { lastSentAt?: number; deferred?: boolean; length?: number } = {}) => ({
    key,
    lastSentAt: over.lastSentAt ?? 0,
    deferred: over.deferred ?? false,
    length: over.length ?? 100,
  });
  const limits = { maxChunks: 16, maxBytes: 1_048_576, maxStatuses: 16 };

  it("4 本の会話に送っていないバイト列があれば、4 つのチャンクを 1 つずつ選ぶ", () => {
    const picked = pickBatch([chunk("a"), chunk("b"), chunk("c"), chunk("d")], [], limits);
    expect(picked.chunks.map((c) => c.key)).toEqual(["a", "b", "c", "d"]);
  });

  it("最後に送った時刻の古い順に並べ、deferred のチャンクを先にする", () => {
    const picked = pickBatch(
      [chunk("new", { lastSentAt: 300 }), chunk("old", { lastSentAt: 100 }), chunk("deferred", { lastSentAt: 500, deferred: true }), chunk("mid", { lastSentAt: 200 })],
      [],
      limits,
    );
    expect(picked.chunks.map((c) => c.key)).toEqual(["deferred", "old", "mid", "new"]);
  });

  it("16 個ちょうどで止まり、17 本目の会話は次の要求に回る", () => {
    const pending = Array.from({ length: 17 }, (_, i) => chunk(`s${String(i).padStart(2, "0")}`, { lastSentAt: i }));
    const picked = pickBatch(pending, [], limits);
    expect(picked.chunks).toHaveLength(16);
    expect(picked.chunks.map((c) => c.key)).not.toContain("s16");
  });

  it("本文の合計 1 MB ちょうどまで選び、超える 5 つ目は選ばない", () => {
    const quarter = 262_144;
    const five = Array.from({ length: 5 }, (_, i) => chunk(`s${i}`, { length: quarter, lastSentAt: i }));
    const picked = pickBatch(five, [], limits);
    expect(picked.chunks).toHaveLength(4);
    expect(picked.chunks.reduce((sum, c) => sum + c.length, 0)).toBe(1_048_576);
  });

  it("同じ会話の 2 つ目のチャンクは選ばない", () => {
    const picked = pickBatch([chunk("a"), chunk("a"), chunk("b")], [], limits);
    expect(picked.chunks.map((c) => c.key)).toEqual(["a", "b"]);
  });

  it("欠落範囲のマーカー（本文 0）は本文の合計に入れない", () => {
    const picked = pickBatch([chunk("g", { length: 0 }), ...Array.from({ length: 4 }, (_, i) => chunk(`s${i}`, { length: 262_144, lastSentAt: i + 1 }))], [], limits);
    expect(picked.chunks).toHaveLength(5);
  });

  it("変わった status を 16 個ちょうどまで選ぶ", () => {
    const statuses = Array.from({ length: 17 }, (_, i) => ({ id: i }));
    expect(pickBatch([], statuses, limits).statuses).toHaveLength(16);
    expect(pickBatch([], statuses.slice(0, 16), limits).statuses).toHaveLength(16);
  });

  it("送っていないバイト列も変わった status も無ければ空", () => {
    expect(pickBatch([], [], limits)).toEqual({ chunks: [], statuses: [] });
  });
});

describe("ログの対応表の、PC 全体で 1 本の要求", () => {
  const kinds: readonly RequestKind[] = RUNTIME_LOG_PC_REQUESTS;

  it.each(["chunk", "session_secrets", "cloud_tokens", "session_messages", "browser_connections", "session_reports", "approval"] satisfies RequestKind[])("セッションの分を運ぶ %s は入れない", (kind) => {
    expect(kinds).not.toContain(kind);
  });
});

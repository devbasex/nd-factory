import { describe, expect, it } from "vitest";
import { formatDuration } from "../src/i18n/format.ts";
import type { QueueRun, SessionQueue } from "../src/screens/local/queue-view.ts";
import { activityOf, type ActivitySource, shortTokens } from "../src/screens/local/session-activity.ts";
import type { DisplayUnit } from "../src/transcript/types.ts";

// 会話の末尾の、動いていることを示す 1 行の決め方（#762）。値はどれも作り物

const NOW = Date.parse("2026-01-02T12:00:00.000Z");
const ago = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();

type State = NonNullable<ActivitySource["session"]["state"]>;
const session = (state: Partial<State> | null, over: object = {}) =>
  ({ last_chunk_at: ago(600), state: state === null ? null : { kind: "waiting", at: ago(10), ...state }, ...over }) as ActivitySource["session"];
const machine = (over: object = {}) => ({ state: "online", paused: false, last_heartbeat_at: ago(10), dev_container_input: true, ...over }) as ActivitySource["machine"];
const run = (issue: number, over: Partial<QueueRun> = {}): QueueRun => ({
  repo: "acme-app", issue, result: "running", step: "check", reason: null, pr: null, usd: 0, started_at: ago(603), updated_at: ago(300),
  steps: [{ id: "check", label: "検査", state: "running", seconds: null, retries: 0, output: null }], ...over,
});
const queue = (runs: QueueRun[], over: Partial<SessionQueue> = {}): SessionQueue => ({ status_version: "1", state: null, concurrency: null, running: null, items: [], runs, ...over });
const assistant = (lastAt: string, tokens: number | null, pending: object | null = null): DisplayUnit => ({
  kind: "assistant", key: lastAt, at: lastAt, lastAt, model: null, ...(tokens === null ? {} : { outputTokens: tokens }), source: { lines: [0] },
  blocks: pending === null ? [] : [{ type: "tool_use", id: "t", name: "Bash", input: pending, result: null, resultAgentId: null }],
});

const of = (over: Partial<ActivitySource>, now = NOW) =>
  activityOf({ online: true, machine: machine(), session: session({}), stopped: false, queue: null, approvalsWaiting: false, units: [], ...over }, now);

describe("状態ごとに出すもの", () => {
  it("考えている間は、今の作業を始めた時刻と、今の作業の応答だけの token の数", () => {
    const units = [assistant(ago(100), 9000), assistant(ago(10), 700), assistant(ago(5), 324)];
    expect(of({ session: session({ kind: "working", since: ago(14) }), units })).toEqual({ kind: "thinking", since: NOW - 14_000, tokens: 1024, background: 0 });
  });

  it("token の数が会話ログに無いか、始めた時刻が届いていなければ、値を作らない", () => {
    expect(of({ session: session({ kind: "working", since: ago(14) }), units: [assistant(ago(5), null)] })).toMatchObject({ tokens: null });
    expect(of({ session: session({ kind: "working" }), units: [assistant(ago(5), 700)] })).toEqual({ kind: "thinking", since: null, tokens: null, background: 0 });
  });

  it("結果の来ていないツールは、添えられた説明かツールの名前で出す。前の作業で途切れたツールは出さない", () => {
    const working = session({ kind: "working", since: ago(90) });
    expect(of({ session: working, units: [assistant(ago(80), 10, { command: "npm test", description: "テスト" })] })).toEqual({ kind: "tool", name: "テスト", since: NOW - 80_000, background: 0 });
    expect(of({ session: working, units: [assistant(ago(80), 10, { command: "npm test" })] })).toMatchObject({ name: "Bash" });
    expect(of({ session: working, units: [assistant(ago(200), 10, {})] })).toMatchObject({ kind: "thinking" });
  });

  it("指示待ちでも、動いている実行があれば、その数と、最も早く始まった時刻を出す", () => {
    const runs = [run(569), run(976, { started_at: ago(60) }), run(4, { result: "done" })];
    expect(of({ queue: queue(runs) })).toEqual({ kind: "background", count: 2, since: NOW - 603_000 });
  });

  it("作業中に裏の実行も動いていれば、していることに、裏で動いている数を添える", () => {
    expect(of({ session: session({ kind: "working", since: ago(14) }), queue: queue([run(1), run(2)]) })).toEqual({ kind: "thinking", since: NOW - 14_000, tokens: null, background: 2 });
  });

  it("実行が無く、背景のコマンドが残っていれば、数を出す", () => {
    expect(of({ session: session({ background: { count: 2, since: ago(30) } }) })).toEqual({ kind: "background", count: 2, since: NOW - 30_000 });
  });

  it("人の答えを待つのは、問い・端末の選択画面・待っている承認。承認を待っていても、ほかの実行が動いていれば動いている", () => {
    expect(of({ session: session({ kind: "asking" }), queue: queue([run(1)]) })).toMatchObject({ kind: "asking" });
    expect(of({ session: session({ kind: "working", terminal_waiting: true }) })).toMatchObject({ kind: "asking" });
    expect(of({ session: session({ kind: "asking" }), queue: queue([run(1)]) })).toMatchObject({ background: { kind: "background", count: 1 } });
    expect(of({ approvalsWaiting: true })).toMatchObject({ kind: "asking" });
    expect(of({ approvalsWaiting: true, queue: queue([run(1)]) })).toMatchObject({ kind: "background" });
  });

  it("フロントから答えられない開発コンテナの会話では、回答を待っていると出さない。裏の作業は出す（#952）", () => {
    const refused = machine({ dev_container_input: false });
    expect(of({ machine: refused, session: session({ kind: "asking" }) })).toBeNull();
    expect(of({ machine: refused, session: session({ terminal_waiting: true, background: { count: 1, since: ago(30) } }) })).toMatchObject({ kind: "background" });
    const browser_approval = { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at: ago(-60) };
    expect(of({ machine: refused, session: session({ browser_approval, background: { count: 1, since: ago(30) } }) })).toMatchObject({ kind: "background" });
    expect(of({ machine: refused, session: session({ kind: "asking" }, { container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e952" }) })).toMatchObject({ kind: "asking" });
  });

  it("裏のコマンドがブラウザーでの承認を待つ間は、裏の作業でなく、人の答えを待っていると出す。期限が切れたら数えない", () => {
    const waiting = (expires_at: string) =>
      of({ session: session({ background: { count: 1, since: ago(30) }, browser_approval: { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at } }) });
    expect(waiting(ago(-60))).toMatchObject({ kind: "asking" });
    expect(waiting(ago(1))).toMatchObject({ kind: "background" });
  });

  it("次の指示を待っている・終わった実行だけ・中断したキュー・止まったコンテナ・一時停止・状態の届かない会話では、何も出さない", () => {
    expect(of({})).toBeNull();
    expect(of({ queue: queue([run(1, { result: "done" }), run(2, { result: "stopped" }), run(3, { result: "lost" })]) })).toBeNull();
    const item = { kind: "issue", repo: "acme-app", name: "#1", result: "running", reason: null, title: null, position: null, waits: null };
    expect(of({ queue: queue([run(1)], { state: "paused", items: [item] }) })).toBeNull();
    expect(of({ stopped: true, queue: queue([run(1)]) })).toBeNull();
    expect(of({ machine: machine({ paused: true }), queue: queue([run(1)]) })).toBeNull();
    expect(of({ session: session(null) })).toBeNull();
    expect(of({ session: session({ kind: "ended" }) })).toBeNull();
  });
});

describe("知らせが途切れたとき", () => {
  it("状態を確かめた時刻から 180 秒を過ぎると、切れているに変わる。新しい行が届いていれば、その時刻から数える", () => {
    const source = { session: session({ kind: "working", at: ago(0) }, { last_chunk_at: ago(60) }), queue: queue([run(1)]) };
    expect(of(source, NOW + 180_000)).toMatchObject({ kind: "thinking" });
    expect(of(source, NOW + 180_001)).toEqual({ kind: "disconnected", at: NOW });
    expect(of({ session: session({ kind: "working", at: ago(300) }, { last_chunk_at: ago(60) }) })).toMatchObject({ kind: "thinking" });
  });

  it("マシンかフロントがつながっていなければ、待たずに切れているとする", () => {
    expect(of({ machine: machine({ state: "offline" }) })).toEqual({ kind: "disconnected", at: NOW - 10_000 });
    expect(of({ online: false })).toMatchObject({ kind: "disconnected" });
  });

  it("会話が終わって裏の実行だけが残るときは、最後のハートビートから数える", () => {
    const source = { session: session({ kind: "ended", at: ago(900) }), queue: queue([run(1)]) };
    expect(of(source)).toMatchObject({ kind: "background" });
    expect(of({ ...source, machine: machine({ last_heartbeat_at: ago(200) }) })).toEqual({ kind: "disconnected", at: NOW - 200_000 });
  });
});

it("経過時間と token の数の形", () => {
  const ja = (seconds: number) => formatDuration(seconds * 1000, { locale: "ja" });
  expect([ja(-3), ja(14), ja(80), ja(603), ja(7500)]).toEqual(["0 秒", "14 秒", "1 分 20 秒", "10 分 3 秒", "2 時間 5 分"]);
  expect([shortTokens(999), shortTokens(1024)]).toEqual(["999", "1.0k"]);
});

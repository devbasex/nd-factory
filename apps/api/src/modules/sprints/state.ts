import { isDeepStrictEqual } from "node:util";
import { type LaneInstructionResult, type LaneRun, type LaneRunItem, NDF_STATUS_VERSION } from "@nd-factory/contracts/machine-endpoint";
import type { ProgressEventRow } from "@nd-factory/contracts/rows/events";
import { type LaneIssue, type LaneRow, type SprintRow } from "@nd-factory/contracts/rows/sprints";
import { redact } from "@nd-factory/core/redact";

// スプリント・レーン・課題の状態の規則（docs/nd-factory/detail/sprints.md）。表にも時計にも触れない

type LaneState = LaneRow["state"];
type StopReason = NonNullable<LaneRow["stop_reason"]>;

// 割り当てた指示を受け取らないとき、枠を返して待ちへ戻すまで
export const UNCLAIMED_MS = 600_000;
// プロセスが消えてから、止まったとするまで（tmux の中の繰り返しが起動し直すのを待つ）
export const LOST_MS = 600_000;
// 起動してから、どの課題も動き出さないときに、止まったとするまで
export const NOT_STARTED_MS = 600_000;
// マシンの時計のずれを直した後も残る誤差
const CLOCK_SLACK_MS = 5_000;

const ENDED_ISSUES: ReadonlySet<LaneIssue["state"]> = new Set(["done", "partial", "failed", "dropped"]);
const REPORTING: ReadonlySet<LaneState> = new Set(["assigned", "running", "waiting_human", "stopped"]);

export const holdsSlot = (state: LaneState): boolean => state === "assigned" || state === "running";
export const isEnded = (state: LaneState): boolean => state === "finished" || state === "failed" || state === "canceled";
export const isUnfinished = (issue: LaneIssue): boolean => !ENDED_ISSUES.has(issue.state);
export const numberOf = (issue: string): number => Number(issue.slice(issue.indexOf("#") + 1));

// マシンが進みを知らせるレーンか
export const isReporting = (lane: LaneRow): boolean => lane.generation > 0 && REPORTING.has(lane.state);
// 取り消しを求めて、マシンで止まるのを待っているか
export const isCanceling = (lane: LaneRow): boolean => lane.cancel_requested !== undefined && !isEnded(lane.state);
// マシンで ndf run が動いているかもしれないか。人を待つか止まったレーンでも、順番を待つ課題と、渡した答えの続きが動き出しうる
const mayRun = (lane: LaneRow): boolean =>
  lane.state === "running" ||
  (lane.state === "assigned" && lane.received_at !== undefined) ||
  ((lane.state === "waiting_human" || lane.state === "stopped") && lane.issues.some((i) => i.state === "waiting" || (i.state === "waiting_human" && i.approval?.answered === true)));

export type EventDraft = Pick<ProgressEventRow, "lane_id" | "generation" | "kind" | "issue" | "step" | "pr">;
export type LaneChange = { readonly lane: LaneRow; readonly events: readonly EventDraft[] };

// undefined の項目を落とす（行に無い列として書く）
const compact = <T extends object>(value: { readonly [K in keyof T]: T[K] | undefined }): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

const laneEvent = (lane: LaneRow, kind: EventDraft["kind"]): EventDraft => ({ lane_id: lane.lane_id, generation: lane.generation, kind });

// 状態と課題を替えた行。終わったら索引の鍵を外す
function moved(lane: LaneRow, over: { readonly [K in keyof LaneRow]?: LaneRow[K] | undefined }): LaneRow {
  const next = { ...lane, ...over } as LaneRow;
  return compact<LaneRow>({
    ...next,
    waiting_issues: next.issues.filter((i) => i.state === "waiting_human" && i.approval?.answered !== true).length,
    ...(isEnded(next.state) ? { open_machine_id: undefined, open_team_id: undefined } : {}),
  } as LaneRow);
}

const unfinishedTo = (lane: LaneRow, state: LaneIssue["state"], over: Partial<LaneIssue> = {}): LaneIssue[] =>
  lane.issues.map((i) => (isUnfinished(i) ? compact<LaneIssue>({ issue: i.issue, title: i.title, state, step: i.step, pr: i.pr, usd_minor: i.usd_minor, ...over } as LaneIssue) : i));

// 課題の状態を上から順に当てる。どれにも当たらなければ（動いているものが無く、待ちが残る）今の状態のまま
function laneStateOf(current: LaneState, issues: readonly LaneIssue[]): LaneState {
  const has = (state: LaneIssue["state"]): boolean => issues.some((i) => i.state === state);
  if (has("running")) return "running";
  if (has("waiting_human")) return "waiting_human";
  if (has("stopped")) return "stopped";
  return issues.some(isUnfinished) ? current : "finished";
}

// 今の工程。動いている課題、無ければ人を待つか止まった課題の工程
export function phaseOf(lane: Pick<LaneRow, "issues">): string | undefined {
  const unfinished = lane.issues.filter(isUnfinished);
  return (unfinished.find((i) => i.state === "running" && i.step !== undefined) ?? unfinished.find((i) => i.step !== undefined))?.step;
}

export const assigned = (lane: LaneRow, now: string): LaneChange => {
  const next = moved(lane, { state: "assigned", generation: lane.generation + 1, assigned_at: now, received_at: undefined, stop_reason: undefined, updated_at: now });
  return { lane: next, events: [laneEvent(next, "assigned")] };
};

// 受け取られなかった割り当てを待ちへ戻す。並び直しは待ち始めた順の末尾から
export const unassigned = (lane: LaneRow, now: string): LaneChange => ({ lane: moved(lane, { state: "waiting", queued_at: now, assigned_at: undefined, updated_at: now }), events: [] });

export const received = (lane: LaneRow, now: string): LaneChange => ({ lane: { ...lane, received_at: now }, events: [] });

export const launched = (lane: LaneRow, now: string): LaneChange => ({ lane: moved(lane, { state: "running", updated_at: now }), events: [laneEvent(lane, "running")] });

const textOf = (text: string | null): string | undefined => (text === null ? undefined : (redact(text) as string));

export const launchFailed = (lane: LaneRow, reason: StopReason, text: string | null, now: string): LaneChange => ({
  lane: moved(lane, { state: "stopped", stop_reason: reason, issues: unfinishedTo(lane, "stopped", compact<Partial<LaneIssue>>({ stop_reason: reason, stop_text: textOf(text) })), updated_at: now }),
  events: [laneEvent(lane, "stopped")],
});

// 続きから流す。終わっていない課題だけを待ちに戻し、額と工程は残す（履歴と費用を 1 本につなぐ）。指示は割り当てのときに出す
export const resumed = (lane: LaneRow, now: string): LaneChange => ({
  lane: moved(lane, { state: "waiting", issues: unfinishedTo(lane, "waiting"), queued_at: now, stop_reason: undefined, assigned_at: undefined, received_at: undefined, status_unreadable: false, updated_at: now }),
  events: [laneEvent(lane, "resumed")],
});

const canceled = (lane: LaneRow, now: string): LaneChange => ({ lane: moved(lane, { state: "canceled", issues: unfinishedTo(lane, "dropped"), updated_at: now }), events: [laneEvent(lane, "canceled")] });

// 取り消す。ndf run が動いていないレーンはすぐに、動いているかもしれないレーンは、マシンへ止める指示を出すだけにする。
// 止まったと届く前に「取り消した」と示すと、その間にマージが済んだときに食い違う
export const canceling = (lanes: Iterable<LaneRow>, reason: string, now: string): LaneChange[] =>
  [...lanes].flatMap((lane) => {
    if (isEnded(lane.state)) return [];
    if (!mayRun(lane)) return [canceled(lane, now)];
    if (lane.cancel_requested !== undefined) return [];
    return [{ lane: { ...lane, cancel_requested: { reason }, updated_at: now }, events: [laneEvent(lane, "canceling")] }];
  });

// マシンが止めた。止まる前に終わった課題は終わったまま残し、ほかを外す
export function stoppedByMachine(lane: LaneRow, run: Extract<LaneInstructionResult, { state: "stopped" }>, clock: RunClock): LaneChange {
  const last = afterRun(lane, run, clock) ?? { lane, events: [] };
  if (isEnded(last.lane.state)) return last;
  const end = canceled(last.lane, new Date(clock.nowMs).toISOString());
  return { lane: end.lane, events: [...last.events, ...end.events] };
}

// マシンの登録を解除した。続きを流せる場所が無い
export const machineLost = (lane: LaneRow, now: string): LaneChange => ({
  lane: moved(lane, { state: "failed", stop_reason: "machine_lost", issues: unfinishedTo(lane, "failed", { stop_reason: "machine_lost" }), updated_at: now }),
  events: [laneEvent(lane, "failed")],
});

type RunClock = { readonly nowMs: number; readonly skewMs: number };

// NDF の止まった理由の種類の訳。知らない種類は訳さず、理由の文だけを見せる
const STOP_KINDS: ReadonlyMap<string, StopReason> = new Map([
  ["login_missing", "login_required"],
  ["usage_limit", "account_limit"],
  ["input_wait", "input_wait"],
  ["relaunch_limit", "relaunch_limit"],
]);

// NDF の result と、止まった理由の種類だけで決める。知らない値は前の状態を残し、値の名前だけを添える。reason の文は添えるだけで、状態を決めない（I6）
function issueAfter(issue: LaneIssue, item: LaneRunItem, clock: RunClock): LaneIssue {
  const base = { issue: issue.issue, title: issue.title, step: item.step ?? issue.step, pr: item.pr ?? issue.pr, usd_minor: Math.round(item.usd * 100) };
  const stop = (reason: StopReason): LaneIssue => to("stopped", compact<Partial<LaneIssue>>({ stop_reason: reason, stop_text: textOf(item.stop?.detail ?? item.reason), stop_config_dir: item.stop?.config_dir, stop_resets_at: item.stop?.resets_at, attach: item.stop?.attach }));
  const known = STOP_KINDS.get(item.stop?.kind ?? "");
  const to = (state: LaneIssue["state"], over: Partial<LaneIssue> = {}): LaneIssue => compact<LaneIssue>({ ...base, state, ...over } as LaneIssue);
  switch (item.result) {
    case "running":
      return to("running", compact<Partial<LaneIssue>>({ attach: item.attach }));
    case "waiting":
      // 要約値が違えば、別の承認。前の依頼は外れ（rows.ts が取り消す）、新しい依頼を待つ
      return to("waiting_human", compact<Partial<LaneIssue>>({ approval: item.approval_digest === undefined || item.approval_digest === issue.approval?.digest ? issue.approval : { digest: item.approval_digest } }));
    case "stopped":
      return stop(known ?? "run_stopped");
    // 端末で `ndf run --stop` を打ったか、取り消しの指示で止めた
    case "stopped_by_user":
      return stop("stopped_by_user");
    case "lost": {
      // 繰り返しが諦めたなど、理由が分かっていれば、起動し直すのを待たない
      if (known !== undefined) return stop(known);
      const since = issue.lost_since ?? new Date(clock.nowMs).toISOString();
      const stopped = clock.nowMs - Date.parse(since) >= LOST_MS;
      return to(stopped ? "stopped" : "running", { lost_since: since, ...(stopped ? compact<Partial<LaneIssue>>({ stop_reason: "run_lost", stop_text: textOf(item.stop?.detail ?? null) }) : {}) });
    }
    case "done":
      return to("done");
    case "partial":
      return to("partial", item.unmet.length === 0 ? {} : { unmet: item.unmet });
    default:
      return { ...issue, unreadable: item.result };
  }
}

const KIND_OF: Partial<Record<LaneIssue["state"], EventDraft["kind"]>> = { running: "running", waiting_human: "waiting_human", stopped: "stopped", done: "done", partial: "partial" };

// 課題の進みの事象。状態・工程・PR・読めない値のどれかが変わったときだけ 1 件（額だけの変わりは事象にしない）
function issueEvent(lane: LaneRow, before: LaneIssue, after: LaneIssue): EventDraft[] {
  const same = before.state === after.state && before.step === after.step && before.pr === after.pr && before.unreadable === after.unreadable;
  const kind = after.unreadable === undefined ? KIND_OF[after.state] : "unreadable";
  return same || kind === undefined ? [] : [compact<EventDraft>({ ...laneEvent(lane, kind), issue: after.issue, step: after.step, pr: after.pr })];
}

// 進みの一覧を当てる。前の世代・進みを受けない状態・変わらない一覧なら null（I7・I13）
export function afterRun(lane: LaneRow, run: LaneRun, clock: RunClock): LaneChange | null {
  if (!isReporting(lane) || run.generation !== lane.generation) return null;
  const now = new Date(clock.nowMs).toISOString();
  if (run.status_version !== JSON.stringify(NDF_STATUS_VERSION)) {
    // 行の形が違うかもしれないので、どの行も訳さない（I6）
    return lane.status_unreadable ? null : { lane: { ...lane, status_unreadable: true, updated_at: now }, events: [laneEvent(lane, "unreadable")] };
  }
  // 割り当ての前に書かれた記録は、前に流したときの結果で、今の指示の結果ではない
  const since = Date.parse(lane.assigned_at ?? now) - CLOCK_SLACK_MS;
  const isCurrent = (iso: string): boolean => Date.parse(iso) - clock.skewMs >= since;
  const items = new Map(
    run.items.flatMap((i): [number, LaneRunItem][] => {
      if (i.result === "running" || isCurrent(i.updated_at)) return [[i.issue, i]];
      // 記録は前に流したときのままで、止まった理由だけが新しい。今の指示では、始める前に止まっている
      return i.stop !== undefined && isCurrent(i.stop.at) ? [[i.issue, { ...i, result: "stopped" }]] : [];
    }),
  );
  const events: EventDraft[] = [];
  const issues = lane.issues.map((issue) => {
    const item = items.get(numberOf(issue.issue));
    // 人が外した課題は、後から届いた進みで戻さない
    if (item === undefined || issue.state === "dropped") return issue;
    const next = issueAfter(issue, item, clock);
    events.push(...issueEvent(lane, issue, next));
    return next;
  });
  if (!lane.status_unreadable && isDeepStrictEqual(issues, lane.issues)) return notStarted(lane, clock.nowMs);
  const state = laneStateOf(lane.state, issues);
  return { lane: moved(lane, { state, issues, status_unreadable: false, stop_reason: state === "stopped" ? issues.find((i) => i.state === "stopped")?.stop_reason : undefined, updated_at: now }), events };
}

// 起動したのに、待ちの課題だけが残ったまま動き出さない。始める前に止まった理由を出さない古い NDF のマシンのために残し、分からないことだけを示す
function notStarted(lane: LaneRow, nowMs: number): LaneChange | null {
  const idle = lane.state === "running" && !lane.issues.some((i) => i.state === "running") && nowMs - Date.parse(lane.updated_at) >= NOT_STARTED_MS;
  return idle ? launchFailed(lane, "run_not_started", null, new Date(nowMs).toISOString()) : null;
}

// 承認の依頼をまだ作っていない、人を待つ課題
export const wantsApproval = (issue: LaneIssue): boolean => issue.state === "waiting_human" && issue.approval !== undefined && issue.approval.id === undefined;

// 課題が待っている承認に、作った依頼の ID を結ぶ。前の世代・別の承認・もう結んだ承認なら null
export function approvalRequested(lane: LaneRow, at: { readonly generation: number; readonly issue: number; readonly digest: string }, approvalId: string, now: string): LaneChange | null {
  const wanted = (i: LaneIssue): boolean => numberOf(i.issue) === at.issue && wantsApproval(i) && i.approval?.digest === at.digest;
  if (!isReporting(lane) || lane.generation !== at.generation || !lane.issues.some(wanted)) return null;
  return { lane: moved(lane, { issues: lane.issues.map((i) => (wanted(i) ? { ...i, approval: { digest: at.digest, id: approvalId } } : i)), updated_at: now }), events: [] };
}

// その依頼の答えをまだ待っている課題
export const awaiting = (lane: LaneRow, approvalId: string): LaneIssue | undefined => lane.issues.find((i) => i.state === "waiting_human" && i.approval?.id === approvalId && i.approval.answered !== true);

// 答えを確定し、NDF へ渡すのを待っている課題
export const answeredIssues = (lane: LaneRow): LaneIssue[] => lane.issues.filter((i) => i.state === "waiting_human" && i.approval?.answered === true && i.approval.id !== undefined);

// 答えを渡せなかった。もう一度答えられるように、待つ数へ戻す
export const answerReturned = (lane: LaneRow, approvalId: string, now: string): LaneChange => ({
  lane: moved(lane, { issues: lane.issues.map((i) => (i.approval?.id === approvalId ? { ...i, approval: { digest: i.approval.digest, id: approvalId } } : i)), updated_at: now }),
  events: [],
});

// 答えを確定した。待つ数から外し、drop ならその課題だけを外す。どの課題も外したレーンは、完了でなく取り消しにする（後ろのレーンを流さない）
export function approvalAnswered(lane: LaneRow, approvalId: string, drop: boolean, now: string): LaneChange {
  const target = awaiting(lane, approvalId);
  const issues = lane.issues.map((i): LaneIssue => (i !== target || i.approval === undefined ? i : { ...i, ...(drop ? { state: "dropped" as const } : {}), approval: { ...i.approval, answered: true } }));
  if (!drop || target === undefined) return { lane: moved(lane, { issues, updated_at: now }), events: [] };
  const state = issues.every((i) => i.state === "dropped") ? "canceled" : laneStateOf(lane.state, issues);
  const stopReason = state === "stopped" ? issues.find((i) => i.state === "stopped")?.stop_reason : undefined;
  return { lane: moved(lane, { issues, state, stop_reason: stopReason, updated_at: now }), events: [compact<EventDraft>({ ...laneEvent(lane, "canceled"), issue: target.issue, step: target.step, pr: target.pr })] };
}

// 前のレーンがすべて完了したか
export const isReady = (lane: LaneRow, lanes: ReadonlyMap<string, LaneRow>): boolean => lane.after.every((id) => lanes.get(id)?.state === "finished");

// 前のレーンを取り消すか失敗になったら、その後ろの待ちのレーンを末端まで取り消す
export function cancelFollowers(lanes: ReadonlyMap<string, LaneRow>, now: string): LaneChange[] {
  const all = new Map(lanes);
  const out: LaneChange[] = [];
  for (let again = true; again; ) {
    again = false;
    for (const lane of all.values()) {
      const broken = lane.after.some((id) => ["canceled", "failed"].includes(all.get(id)?.state ?? ""));
      if (!broken || isEnded(lane.state)) continue;
      const change = canceled(lane, now);
      all.set(lane.lane_id, change.lane);
      out.push(change);
      again = true;
    }
  }
  return out;
}

// レーンからスプリントの状態を数え直す（sprints.md の「スプリントの状態」の表）。
// 止まったか人を待つレーンの後ろの待ちは、人が動くまで進まないので「動いている」に数えない
export function sprintStateOf(lanes: ReadonlyMap<string, LaneRow>): SprintRow["state"] {
  const all = [...lanes.values()];
  if (all.every((l) => isEnded(l.state))) return all.some((l) => l.state === "finished") ? "finished" : "canceled";
  const blocked = (lane: LaneRow): boolean =>
    lane.after.some((id) => {
      const before = lanes.get(id);
      return before !== undefined && (before.state === "stopped" || before.state === "waiting_human" || (before.state === "waiting" && blocked(before)));
    });
  return all.some((l) => holdsSlot(l.state) || (l.state === "waiting" && !blocked(l))) ? "running" : "stopped";
}

// 前のレーンの順が輪になるか
export function hasCycle(after: ReadonlyMap<string, readonly string[]>): boolean {
  const done = new Set<string>();
  const visit = (id: string, path: ReadonlySet<string>): boolean => {
    if (path.has(id)) return true;
    if (done.has(id)) return false;
    const found = (after.get(id) ?? []).some((next) => visit(next, new Set([...path, id])));
    done.add(id);
    return found;
  };
  return [...after.keys()].some((id) => visit(id, new Set()));
}


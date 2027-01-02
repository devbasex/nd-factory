import { generatePath } from "react-router";
import { isAnswerable } from "@nd-factory/contracts/answerable";
import { isSessionRun } from "@nd-factory/contracts/ndf-run";
import { questionOpenedAt } from "@nd-factory/contracts/local-question";
import { failurePlace } from "@nd-factory/contracts/queue-failures";
import type { BrowserApproval, TerminalWaitingKind } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import { machineSettingsPath, routePath } from "../../routes/route-table.ts";
import { preparingPath } from "../local/new-session-dialog.tsx";
import { stateKindOf } from "../local/group-sessions.ts";
import type { EscalatedNote, QueueFailure } from "../local/queue-view.ts";
import { currentConversation, type ListedSession, sortSessions } from "../local/session-list.ts";
import { isAtSession } from "../local/session-place.ts";
import { panelOfGate, withPanel } from "../local/side-panel.tsx";
import { isInputRefused } from "../shared/dev-container-input.tsx";
import { foldSame, sameApprovalKey } from "./same-approval.ts";

// 自分の答えを待つもの（docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」）。「承認待ち・問い合わせ」のページ・その入口の件数・
// 会話の帯が、同じ値を使う。枠のセッションの一覧と同じ値から決め、一覧の「要対応」と食い違わせない

type ApprovalRow = ListRow<"approvals.list">;
type ContainerRow = ListRow<"session_containers.list">;
type ConfirmationRow = ListRow<"connector_confirmations.list">;
type AuthRequestRow = ListRow<"connector_auth_requests.list">;
type MachineRow = Pick<ListRow<"machines.list">, "machine_id" | "name" | "dev_container_input">;

/**
 * 並べる種類。この 11 だけを並べ、終わったことの知らせは並べない。question は `ndf ask` と標準の質問、verification は `ndf ask` の検証依頼、
 * permission は端末での選択（ツールの許可など）、browser は会話のコマンドが待つブラウザーでの承認、interrupted は失敗でなく途中で中断した実行、
 * resume は捌く会話が無いセッションの失敗をまとめた再開の案内（#1656）、
 * connector はコネクタの書き込みの確認（docs/nd-factory/connectors.md の「書き込みの確認」）、
 * auth はコネクタの認証の依頼（docs/nd-factory/connector-auth-requests.md）
 */
export const BELL_KINDS = ["approval", "question", "verification", "permission", "browser", "failure", "interrupted", "login", "resume", "connector", "auth"] as const;
export type BellKind = (typeof BELL_KINDS)[number];

/** 答えるまで会話が進まない種類。`ndf ask` の質問・承認・失敗・中断を待つ間は、会話を続けられる */
export const blocksConversation = (item: Pick<BellItem, "about">): boolean => item.about.type === "question" || item.about.type === "permission" || item.about.type === "browser";

/** 止まった実行 1 つ。step は止まった工程の名前、stepId はその ID、reason は実行の理由（続きがまた同じ所で止まったかを見分ける） */
export type WaitingRun = { issue: number; updatedAt: string; step: string | null; stepId: string | null; reason: string | null };
/** 実行の無い、止まったキューの項目（リリースの失敗など）。対処済みにするときに指す */
export type WaitingItem = { repo: string; name: string; reason: string | null };

/** 認証の依頼で待っているセッション。name は分からなければ null、sessionKey と place は会話が一覧に無ければ null */
export type AuthSession = { id: string; name: string | null } & Pick<BellItem, "sessionKey" | "place">;

/** 答えるのに要る値。`ndf ask` の質問と検証依頼は、承認と同じ依頼なので approval */
type BellAbout =
  // estimate は検証依頼のかかる時間と影響。ほかの区分と、前の版が端末に残した写しでは null。hold は待たせている依頼の理由と次にすること（#3493）。
  // reasked は、承認を取り直す依頼か。
  // askedFrom は、依頼を出したセッションの置き場。止まったセッションでも残る（place は、答えを渡せる会話が無ければ null）
  // sameKey は、1 枚にまとめる依頼どうしで同じになる鍵（same-approval.ts）。まとめない依頼は null
  | { type: "approval"; approvalId: string; projectId: string; gate: ApprovalRow["gate"]; issues: readonly string[]; version: number; estimate: string | null; reasked: boolean; hold: ApprovalRow["hold"] | null; sameKey: string | null; askedFrom: ApprovalRow["place"] }
  // 標準の質問（AskUserQuestion）。openQuestions は、フロントから答えられる質問の ID
  | { type: "question"; openQuestions: readonly string[] }
  // choice は、端末の選択画面の種類。種類を送らない版の nd ランタイムの会話では other
  | { type: "permission"; choice: TerminalWaitingKind }
  | { type: "browser"; approval: BrowserApproval }
  // run は、続きを流すか一覧から外せる実行。セッションのリポジトリの実行でなければ null。item は、run が無いときに対処済みにできるキューの項目
  // escalated は、捌く者が人へ回したわけと、人がすること（#1507）
  // recordAt は、止まった実行の記録があるリポジトリ（failurePlace）。会話に対処を頼む文に書く。分からなければ null か無い（#1307）
  | { type: "failure"; reason: string | null; run: WaitingRun | null; item: WaitingItem | null; recordAt?: string | null; escalated?: EscalatedNote | null }
  | { type: "interrupted"; cause: "stop" | "lost"; continueProblem: string | null; run: WaitingRun | null; item: WaitingItem | null; recordAt?: string | null; escalated?: EscalatedNote | null }
  // reason は、計画が認証切れで止まったわけ。セッションを始められない準備の失敗では無い
  | { type: "login"; reason?: string | null }
  // 捌く会話が無いセッションの、捌かれていない失敗の数と、そのセッションのコンテナ（#1656）
  | { type: "resume"; count: number; machineId: string; containerId: string }
  | { type: "connector"; confirmation: ConfirmationRow }
  | { type: "auth"; request: AuthRequestRow; sessions: readonly AuthSession[] };

export type BellItem = {
  kind: BellKind;
  // 一覧の中で 1 つに決まる鍵
  key: string;
  // 何を待っているか。承認と `ndf ask` の質問は依頼の題、失敗と中断は Issue（リポジトリと番号）、ブラウザーでの承認はコマンド。ほかは null（種類の名前だけを出す）
  title: string | null;
  // どのセッションか。セッションの名前が分からなければ（会話の無いコンテナ・会話の消えた承認）null
  session: string | null;
  // マシンの名前。コネクタの書き込みの確認と認証の依頼で、頼んだセッションのコンテナが一覧に無ければ null
  machine: string | null;
  // いつから待っているか。分からなければ null
  since: string | null;
  // 選んだときに開くページ（path と後ろの値）
  to: string;
  // 結び付いた一覧の行の鍵。一覧の「要対応」に数える行。会話に結び付かなければ null
  sessionKey: string | null;
  // 結び付いた会話。無ければ null
  place: { machine_id: string; container_id: string; session_id: string } | null;
  // 結び付いた会話が無いときの、依頼のもとのセッションのコンテナの ID。どのプロジェクトの依頼かを出すのに使う
  container?: string;
  about: BellAbout;
};

export type BellSource = {
  rows: readonly ListedSession[];
  machines: readonly MachineRow[];
  containers: readonly ContainerRow[];
  // セッションのコンテナのキューの、失敗したか中断した Issue
  failures: readonly QueueFailure[];
  // 待っている承認。読めていなければ null
  approvals: readonly ApprovalRow[] | null;
  // 待っているコネクタの書き込みの確認
  confirmations: readonly ConfirmationRow[];
  // 待っているコネクタの認証の依頼
  authRequests: readonly AuthRequestRow[];
  // 席のあるチーム。読めていなければ null
  teams: readonly { team_id: string }[] | null;
  // 見えるプロジェクトとそのチーム
  projects: readonly { project_id: string; team_id: string }[];
  // 今の時刻。期限の切れたブラウザーでの承認と、コネクタの書き込みの確認を外す
  now: number;
};

// 再ログインに当たるコンテナの失敗。直し方はマシンでログインし直すことだけ
const LOGIN_PROBLEMS: ReadonlySet<string> = new Set(["claude_login_required", "github_login_required"]);

const placeOf = ({ row }: ListedSession) => ({ machine_id: row.machine_id, container_id: row.container_id, session_id: row.session_id });

const sessionPath = (row: ListedSession["row"]): string =>
  generatePath(routePath("R17"), { machineId: row.machine_id, containerId: row.container_id, sessionId: row.session_id });

// 答えを渡せる会話か。失敗と中断は、止まったコンテナのものも並べ、再開を案内する。止まったコンテナの会話は、一覧でも停止中にする（local-conversation.md の「セッションの一覧」）
const live = (rows: readonly ListedSession[]): readonly ListedSession[] => rows.filter((row) => !row.containerStopped);

/** 「承認待ち・問い合わせ」で、その行を選んで開く URL */
export const waitingPath = (key?: string): string => (key === undefined ? routePath("R16") : `${routePath("R16")}?${new URLSearchParams({ item: key })}`);

/** ベル・アクティビティバーのアイコン・人のマークに重ねる件数。0 件と、読めていない間（null）は出さない */
export const badgeCount = (items: readonly unknown[] | null): string | null => (items === null || items.length === 0 ? null : countText(items.length));

/** 小さく添える件数の文字 */
export const countText = (count: number): string => (count > 99 ? "99+" : String(count));

/** 承認と `ndf ask` の質問の行の鍵 */
export const approvalKey = (approvalId: string): string => `approval:${approvalId}`;

/** 行の鍵が指す、承認と質問の依頼の ID。ほかの種類の行なら null */
export const approvalIdOf = (key: string): string | null => /^approval:(.*)$/.exec(key)?.[1] ?? null;

/** 止まった実行の行の鍵。進捗の「対処する」も、この鍵で同じ行を開く */
export const failureKey = ({ machine_id, session_id, repo, name }: Pick<QueueFailure, "machine_id" | "session_id" | "repo" | "name">): string => `failure:${machine_id}/${session_id}/${repo ?? ""}${name}`;

// 種類ごとの行を決めるのに使う、読み終えた値
type BellContext = {
  readonly machineName: ReadonlyMap<string, string>;
  // 見えるプロジェクトのうち、席のあるチームのものか
  readonly heldProject: (projectId: string) => boolean;
  // PC でフロントからの回答を許していない開発コンテナか
  readonly isRefused: (machineId: string, containerId: string) => boolean;
  // 答えを渡せる自分のマシンの会話（own のうち、コンテナが動いているもの）
  readonly answerable: readonly ListedSession[];
  // 止まったコンテナの会話も含めた、自分のマシンの会話（席の無いチームのコンテナと、回答を許していない開発コンテナの会話を除く）
  readonly own: readonly ListedSession[];
  // 今の時刻。期限の切れたブラウザーでの承認を外す
  readonly now: number;
};

/**
 * 人が今手を打てば進む依頼か。答えられる依頼（answerable）と、リポジトリの登録などを待たせている依頼（hold。#3493）を出す。
 * 確かめられない依頼（unconfirmed。#3610）は、答えても届くか分からないので出さない。前の版が端末に残した写しには answerable が無いので、偽と分かるものだけを外す
 */
export const isActionable = (row: ApprovalRow): boolean => row.unconfirmed == null && (row.answerable !== false || row.hold != null);

// 自分が手を打てる待っている承認。プロジェクトごとに読んだ一覧を重ねるので、同じ依頼は 1 つにする。承認と問い合わせの行は、人へ出た依頼（オーガナイザーが人へ出したか、
// 期限を過ぎたもの）だけを元にし、進捗のキューの計画の asking と実行の waiting からは足さない。オーガナイザーが先に捌くもので、読む周期も違い食い違うため（#1432）
function openApprovals(approvals: readonly ApprovalRow[], { machineName, heldProject, isRefused }: BellContext): (ApprovalRow & { place: NonNullable<ApprovalRow["place"]> })[] {
  return [...new Map(approvals.map((row) => [row.approval_id, row])).values()].flatMap((approval) => {
    const place = approval.place;
    // ほかの人のマシンの承認は、自分では答えられないので数えない
    if (approval.state !== "waiting" || !isActionable(approval) || place === null || !machineName.has(place.machine_id) || !heldProject(approval.project_id) || isRefused(place.machine_id, place.container_id)) return [];
    return [{ ...approval, place }];
  });
}

/** 依頼の区分の、並べる種類。`ndf ask` の質問は質問、検証依頼は検証依頼、ほかは承認 */
export const kindOfGate = (gate: ApprovalRow["gate"]): BellKind => (gate === "ask" ? "question" : gate === "verify" ? "verification" : "approval");

function approvalItems(approvals: ReturnType<typeof openApprovals>, { machineName, answerable }: BellContext): BellItem[] {
  return approvals.map((approval): BellItem => {
    const found = answerable.find(({ row }) => isAtSession(approval.place, row)) ?? null;
    return {
      kind: kindOfGate(approval.gate),
      key: approvalKey(approval.approval_id),
      title: approval.title,
      session: found?.name ?? null,
      machine: machineName.get(approval.place.machine_id)!,
      since: approval.waiting_since,
      // 通知の URL（R6）と同じ場所。会話が残っていれば承認資料のパネル、無ければ承認資料だけのページ
      to:
        found === null
          ? generatePath(routePath("R6"), { projectId: approval.project_id, approvalId: approval.approval_id })
          : `${sessionPath(found.row)}${withPanel("", { panel: panelOfGate(approval.gate), id: approval.approval_id })}`,
      sessionKey: found?.key ?? null,
      place: found === null ? null : placeOf(found),
      about: { type: "approval", approvalId: approval.approval_id, projectId: approval.project_id, gate: approval.gate, issues: approval.issues, version: approval.version, estimate: approval.estimate ?? null, reasked: approval.reasked === true, hold: approval.hold ?? null, sameKey: sameApprovalKey(approval), askedFrom: approval.place },
    };
  });
}

// 会話そのものが待つもの（標準の質問・端末で選ぶ許可など・ブラウザーでの承認）。`ndf ask` の質問か検証依頼を待つ会話も、状態は標準の質問と同じ asking だが、
// 質問と検証依頼は依頼の行で並べる。標準の質問の行は、開いている質問があるときだけ出す。依頼に答えた後、答えがコンテナに届くまでも状態は asking のまま残るので、
// 状態だけで出すと答える先の無い行になる（#1343）。開いている質問は、状態より前の版の nd ランタイムから送られている
function sessionItems({ answerable, now }: BellContext): BellItem[] {
  return answerable.flatMap((row): BellItem[] => {
    const state = row.row.state ?? null;
    const base = {
      session: row.name,
      machine: row.machine.name,
      to: sessionPath(row.row),
      sessionKey: row.key,
      place: placeOf(row),
    };
    const items: BellItem[] = [];
    const openQuestions = row.row.open_questions ?? [];
    // 待ち始めた時刻は種類ごとに違い、分からなければ null にする。状態の at はハートビートのたびに新しくなるので、代わりに使わない
    const opened = openQuestions.flatMap((id) => questionOpenedAt(id) ?? []).sort()[0] ?? null;
    // 質問のカードは会話の末尾に出る
    if (stateKindOf(row.row) === "asking" && openQuestions.length > 0) {
      items.push({ ...base, kind: "question", key: `question:${row.key}`, title: null, since: opened, about: { type: "question", openQuestions } });
    }
    // 端末の印とブラウザーでの承認は、同じコンテナの `ndf run` の会話にも付くことがあるので、人が話す会話だけに数える
    if (row.row.role !== "organizer") return items;
    if (state?.terminal_waiting === true) items.push({ ...base, kind: "permission", key: `permission:${row.key}`, title: null, since: state.terminal_waiting_since ?? null, about: { type: "permission", choice: state.terminal_waiting_kind ?? "other" } });
    const approval = state?.browser_approval;
    if (approval !== undefined && Date.parse(approval.expires_at) > now) {
      items.push({ ...base, kind: "browser", key: `browser:${row.key}/${approval.code}`, title: approval.command, since: approval.since ?? null, about: { type: "browser", approval } });
    }
    return items;
  });
}

// キューの項目を持つコンテナの今の会話と、その項目（実行があれば実行の詳細、無ければキュー）を開く URL。一覧に出す会話が無ければ null
function conversationOfQueue(
  own: readonly ListedSession[],
  { machine_id, session_id, repo, issue }: Pick<QueueFailure, "machine_id" | "session_id" | "repo" | "issue">,
): Pick<BellItem, "session" | "machine" | "to" | "sessionKey" | "place" | "container"> | null {
  const current = currentConversation(own.map(({ row }) => row), { machine_id, container_id: session_id });
  const found = own.find(({ row }) => row === current);
  if (found === undefined) return null;
  return {
    session: found.name,
    machine: found.machine.name,
    to: `${sessionPath(found.row)}${withPanel("", issue === null ? { panel: "queue" } : { panel: "run", ...(repo === null ? {} : { repo }), issue: String(issue) })}`,
    sessionKey: found.key,
    place: placeOf(found),
  };
}

// 項目の題。リポジトリ・項目の名前・Issue の題（読めていれば）をつなぐ
function itemTitle(repo: string | null, name: string, title: string | null): string {
  const suffix = title === null ? "" : ` ${title}`;
  return `${repo ?? ""}${name}${suffix}`;
}

// 外した実行か。もう一度動けば最終更新が進むので、また並ぶ。dismissed_runs は、前の版が端末に残した写しには無い
function isDismissedRun(container: ContainerRow | undefined, run: { issue: number; updatedAt: string }): boolean {
  return container?.dismissed_runs?.some((d) => d.issue === run.issue && run.updatedAt <= d.until) === true;
}

// 対処済みにした項目か。理由が変わるまで出さない。dismissed_items は、前の版が端末に残した写しには無い
function isDismissedItem(container: ContainerRow | undefined, item: { repo: string; name: string; reason: string | null } | null): boolean {
  return item !== null && container?.dismissed_items?.some((d) => d.repo === item.repo && d.name === item.name && d.reason === item.reason) === true;
}

// 止まった項目の、セッションのコンテナのリポジトリの実行。コンテナ・Issue・実行が無いか、ほかのリポジトリの実行なら null
function stoppedRunOf(container: ContainerRow | undefined, { repo, issue, step, run }: Pick<QueueFailure, "repo" | "issue" | "step" | "run">) {
  if (container === undefined || issue === null || run === null || !isSessionRun(repo ?? "-", container.repository)) return null;
  return { issue, updatedAt: run.updatedAt, step, stepId: run.stepId, reason: run.reason };
}

// キューの項目を持つコンテナを指す、行の場所の値。会話が一覧に無くても、失敗を埋もれさせない（#1507）。出してよいコンテナでなければ null
function placeOfQueue(failure: QueueFailure, container: ContainerRow | undefined, { machineName, heldProject, isRefused, own }: BellContext): ReturnType<typeof conversationOfQueue> {
  const found = conversationOfQueue(own, failure);
  const machine = machineName.get(failure.machine_id);
  if (found !== null || container === undefined || machine === undefined || !heldProject(container.project_id) || isRefused(failure.machine_id, failure.session_id)) return found;
  return { session: container.name ?? container.repository, machine, to: waitingPath(failureKey(failure)), sessionKey: null, place: null, container: failure.session_id };
}

/** 捌く会話が無いセッションの失敗をまとめる行の鍵 */
const resumeKey = ({ machine_id, session_id }: Pick<QueueFailure, "machine_id" | "session_id">): string => `resume:${machine_id}/${session_id}`;

/** ベルに出す失敗と、行に使う値 */
type ShownFailure = { readonly failure: QueueFailure; readonly run: ReturnType<typeof stoppedRunOf>; readonly item: QueueFailure["item"]; readonly base: Pick<BellItem, "key" | "title" | "session" | "machine" | "to" | "sessionKey" | "place" | "container" | "since"> };

// 出す失敗だけを、行に使う値にする。出さないものは null
function shownFailure(failure: QueueFailure, containers: readonly ContainerRow[], context: BellContext): ShownFailure | null {
  const { machine_id, session_id, name, title, repo, issue, step, since, run: stopped, waits, settled, held = false } = failure;
  const container = containers.find((c) => c.machine_id === machine_id && c.session_id === session_id);
  const place = placeOfQueue(failure, container, context);
  if (place === null) return null;
  // 人が手を打てない止まり（済んだもの・待てば進むもの・他のマシンの受け持ち・計画かレフェリーか会話が受け持つもの・人へ回した印の無いもの）は出さない。承認と同じ判定を使う
  if (!isAnswerable({ kind: "stopped", step: stopped?.stepId ?? null, waits, settled, handed: held })) return null;
  const run = stoppedRunOf(container, { repo, issue, step, run: stopped });
  if (run !== null && isDismissedRun(container, run)) return null;
  // 対処済みにした実行の無い項目。理由が変われば新しい失敗として、また並ぶ
  const item = run === null ? failure.item : null;
  if (isDismissedItem(container, item)) return null;
  return { failure, run, item, base: { key: failureKey(failure), title: itemTitle(repo, name, title), ...place, since } };
}

function failureItem({ failure, run, item, base }: ShownFailure): BellItem {
  const { machine_id, repo, reason, interrupted, continueProblem, github = null, escalated = null, login = false } = failure;
  // 認証切れは失敗としてでなく、ログインし直す所へ送る
  if (login) return { ...base, kind: "login", to: machineSettingsPath(machine_id, "auth"), about: { type: "login", reason } };
  const rest = { run, item, recordAt: failurePlace({ repo: repo ?? "-", github }), ...(escalated === null ? {} : { escalated }) };
  if (interrupted === null) return { ...base, kind: "failure", about: { type: "failure", reason, ...rest } };
  return { ...base, kind: "interrupted", about: { type: "interrupted", cause: interrupted, continueProblem, ...rest } };
}

/** 早い方の時刻。分からないものは後にする */
const earlier = (a: string | null, b: string | null): string | null => (a === null || (b !== null && b < a) ? b : a);

// 捌く会話が無いセッションの失敗は 1 件ずつ並べず、セッションごとに 1 行の再開の案内にまとめる。いつからかは最も古い失敗
function resumeItems(orphans: readonly ShownFailure[]): BellItem[] {
  const bySession = new Map<string, ShownFailure[]>();
  for (const orphan of orphans) {
    const key = resumeKey(orphan.failure);
    bySession.set(key, [...(bySession.get(key) ?? []), orphan]);
  }
  return [...bySession].map(([key, found]): BellItem => {
    const { failure, base } = found.at(-1)!;
    const since = found.map((shown) => shown.base.since).reduce(earlier);
    const to = base.sessionKey === null ? waitingPath(key) : base.to.split("?")[0]!;
    return { ...base, key, title: null, since, kind: "resume", to, about: { type: "resume", count: found.length, machineId: failure.machine_id, containerId: failure.session_id } };
  });
}

function failureItems(failures: readonly QueueFailure[], containers: readonly ContainerRow[], context: BellContext): BellItem[] {
  const shown = failures.flatMap((failure) => shownFailure(failure, containers, context) ?? []);
  const isOrphan = ({ failure: { login = false, orphan = false } }: ShownFailure): boolean => orphan && !login;
  return [...shown.filter((found) => !isOrphan(found)).map(failureItem), ...resumeItems(shown.filter(isOrphan))];
}

function loginItems(containers: readonly ContainerRow[], { machineName, heldProject }: BellContext): BellItem[] {
  return containers.flatMap((container): BellItem[] => {
    const machine = machineName.get(container.machine_id);
    if (container.state !== "failed" || container.problem === null || !LOGIN_PROBLEMS.has(container.problem.code) || machine === undefined || !heldProject(container.project_id)) return [];
    // 準備のページが、何をすればよいかとやり直しのボタンを出す。会話はまだ無いので一覧の行には結び付けない
    return [
      {
        kind: "login",
        key: `login:${container.machine_id}/${container.session_id}`,
        title: null,
        session: container.repository,
        machine,
        since: container.updated_at,
        to: preparingPath(container.machine_id, container.session_id),
        sessionKey: null,
        place: null,
        container: container.session_id,
        about: { type: "login" },
      },
    ];
  });
}

// コネクタの書き込みの確認。期限が切れたものは、答えても進まないので出さない。本人の接続へ書くものなので、マシンとチームでは絞らない
function confirmationItems(confirmations: readonly ConfirmationRow[], containers: readonly ContainerRow[], { machineName, own, now }: BellContext): BellItem[] {
  return confirmations.flatMap((confirmation): BellItem[] => {
    const { confirmation_id, session_id, created_at, expires_at } = confirmation;
    if (Date.parse(expires_at) <= now) return [];
    const container = containers.find((c) => c.session_id === session_id);
    const conversation = container === undefined ? null : conversationOfQueue(own, { machine_id: container.machine_id, session_id, repo: null, issue: null });
    const machine = container === undefined ? null : (machineName.get(container.machine_id) ?? null);
    const key = `connector:${confirmation_id}`;
    return [{ session: container?.name ?? null, machine, sessionKey: null, place: null, container: session_id, ...conversation, kind: "connector", key, title: null, since: created_at, to: waitingPath(key), about: { type: "connector", confirmation } }];
  });
}

// コネクタの認証の依頼。接続ごとに 1 件で、待っているセッションは中に並べる。行に出すセッションと、もとのプロジェクトは、先に待ち始めたものにする。
// 本人の接続の依頼なので、マシンとチームでは絞らない
function authItems(requests: readonly AuthRequestRow[], containers: readonly ContainerRow[], { machineName, own }: BellContext): BellItem[] {
  return requests.flatMap((request): BellItem[] => {
    const waiting = request.waiting.map(({ session_id }) => {
      const container = containers.find((c) => c.session_id === session_id);
      const conversation = container === undefined ? null : conversationOfQueue(own, { machine_id: container.machine_id, session_id, repo: null, issue: null });
      const name = conversation?.session ?? container?.name ?? container?.repository ?? null;
      return { container, session: { id: session_id, name, sessionKey: conversation?.sessionKey ?? null, place: conversation?.place ?? null } };
    });
    const first = waiting[0];
    if (first === undefined) return [];
    const { container, session } = first;
    const key = `auth:${request.request_id}`;
    return [
      {
        kind: "auth",
        key,
        title: null,
        session: session.name,
        machine: container === undefined ? null : (machineName.get(container.machine_id) ?? null),
        since: request.created_at,
        to: waitingPath(key),
        sessionKey: session.sessionKey,
        place: session.place,
        container: session.id,
        about: { type: "auth", request, sessions: waiting.map((one) => one.session) },
      },
    ];
  });
}

const startedAt = ({ since }: Pick<BellItem, "since">): number => (since === null ? Number.MAX_SAFE_INTEGER : Date.parse(since));

/** 待ち始めた古い順。いつからか分からないものは最後に並べる */
export const bySince = (a: Pick<BellItem, "since">, b: Pick<BellItem, "since">): number => startedAt(a) - startedAt(b);

/**
 * 「承認待ち・問い合わせ」に並べるもの。待ち始めた古い順に並べる。承認かチームが読めていなければ null（0 件と見せない）。
 * 数えるのは自分のマシンのものだけで、席の無いチームのもの（承認のプロジェクト・セッションのコンテナのチーム）と、
 * PC でフロントからの回答を許していない開発コンテナのものは出さない
 */
export function bellItems({ rows, machines, containers, failures, approvals, confirmations, authRequests, teams, projects, now }: BellSource): readonly BellItem[] | null {
  if (approvals === null || teams === null) return null;
  const held = new Set(teams.map((team) => team.team_id));
  const projectTeam = new Map(projects.map((project) => [project.project_id, project.team_id]));
  const machineName = new Map(machines.map((machine) => [machine.machine_id, machine.name]));
  // 見えるプロジェクトのうち、席のあるチームのものか。見えないプロジェクト（席を失ったチームのもの）も外す
  const heldProject = (projectId: string): boolean => held.has(projectTeam.get(projectId) ?? "");
  // フロントから始めたセッションは、コンテナの行がプロジェクトを持つ。席の無いチームのコンテナの会話は出さない
  const lostContainers = new Set(containers.filter((c) => !heldProject(c.project_id)).map((c) => `${c.machine_id}/${c.session_id}`));
  const machineOf = new Map(machines.map((machine) => [machine.machine_id, machine]));
  const isRefused = (machineId: string, containerId: string): boolean => isInputRefused(machineOf.get(machineId), containerId);
  const own = rows.filter((row) => machineName.has(row.machine.machine_id) && !isRefused(row.row.machine_id, row.row.container_id) && !lostContainers.has(`${row.row.machine_id}/${row.row.container_id}`));
  const answerable = live(own);
  const context: BellContext = { machineName, heldProject, isRefused, answerable, own, now };
  const approvalsOpen = openApprovals(approvals, context);
  const items = [
    ...approvalItems(approvalsOpen, context),
    ...sessionItems(context),
    ...failureItems(failures, containers, context),
    ...loginItems(containers, context),
    ...confirmationItems(confirmations, containers, context),
    ...authItems(authRequests, containers, context),
  ];
  return items.sort(bySince);
}

/** 1 枚にまとめる依頼どうしで同じになる鍵。承認でない行と、まとめない依頼は null */
const sameKeyOf = ({ about }: BellItem): string | null => (about.type === "approval" ? about.sameKey : null);

/** 入口の件数にするもの。同じ承認を待つ依頼は、一覧と同じく 1 つに数える。読めていなければ null */
export const countedItems = (items: readonly BellItem[] | null): readonly BellItem[] | null => items && foldSame(items, sameKeyOf).map(({ first }) => first);

/** 同じ承認を待つ依頼のうち、approvalId でないもの。1 回の回答を、この依頼へも届ける */
export const twinsOf = (items: readonly BellItem[] | null, sameKey: string | null, approvalId: string): readonly { approvalId: string; version: number }[] =>
  sameKey === null ? [] : (items ?? []).flatMap(({ about }) => (about.type === "approval" && about.sameKey === sameKey && about.approvalId !== approvalId ? [{ approvalId: about.approvalId, version: about.version }] : []));

/**
 * 一覧の行の状態に、「承認待ち・問い合わせ」に並ぶものを重ねる。人を待つものがあれば、実行中でも要対応にする。答えられない問い（席の無いチームと、回答を許していない開発コンテナのもの）は要対応にしない。
 * 止まったコンテナの会話は、中断した実行があっても停止中のままにする（起動中の数に入れない）。一時停止中の会話も、再開するまで進まないので一時停止中のままにする
 */
export function withAttention(rows: readonly ListedSession[], items: readonly BellItem[] | null): readonly ListedSession[] {
  if (items === null) return rows;
  const waiting = new Set(items.flatMap(({ about, sessionKey }) => (about.type === "auth" ? about.sessions.map((session) => session.sessionKey) : [sessionKey])).filter((key) => key !== null));
  return sortSessions(
    rows.map((row) => {
      if (row.containerStopped || row.state === "paused") return row;
      if (waiting.has(row.key)) return row.state === "attention" ? row : { ...row, state: "attention" as const };
      return row.state === "attention" ? { ...row, state: row.queueRunning ? ("running" as const) : ("idle" as const) } : row;
    }),
  );
}

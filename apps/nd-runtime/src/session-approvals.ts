import { type ApprovalRequest, WAITING_APPROVALS_MAX, type WaitingPlace, type WantedApproval } from "@nd-factory/contracts/machine-endpoint";
import type { ApprovalIssuer } from "@nd-factory/contracts/rows/decisions";
import type { IssueTracker } from "@nd-factory/contracts/values";
import { createClock } from "@nd-factory/core/clock";
import { retractAsk } from "./approval-triages.ts";
import type { Approval } from "./approvals.ts";
import type { CommandRunner } from "./command.ts";
import { githubRepoOf, readRunApprovals, readSupervisorAskings, UNKNOWN_VERSION } from "./ndf-runs.ts";
import { type AskApproval, readAsks } from "./session-asks.ts";
import { trackerOfProject } from "./session-queues.ts";

// セッションのコンテナの中で流した `ndf run` と `ndf supervisor` の、今待っている承認と、会話が `ndf ask` で出した質問を読む
// （docs/nd-factory/detail/decisions.md の「セッションの承認」「質問を会話の中で受ける」）

/** 動いているセッションのコンテナ 1 つ。`run` は、コンテナの中でコマンドを打つ実行器を返す */
export type SessionPlace = { container_id: WaitingPlace["container_id"]; run: (command: string) => CommandRunner };
/** 承認の行の元。`ndf run` の承認・計画（スーパーバイザー）の行・`ndf ask` の質問か検証依頼。手元だけで使い、サーバーへは送らない */
type ApprovalSource = "run" | "plan" | "ask";
/** 待っている承認 1 件と、それを登録するリポジトリ（主リポジトリかサブリポジトリの GitHub の owner/name）と、GitHub でないときのチケットの管理先 */
type PlaceApproval = Approval & { pr: number | null; repository: string; tracker?: IssueTracker; source: ApprovalSource; asker?: string | null };
/** コンテナ 1 つの、今待っている承認。repository は主リポジトリ */
export type PlaceApprovals = { container_id: WaitingPlace["container_id"]; repository: string; approvals: readonly PlaceApproval[] };

/** コンテナの中のクローンの場所の形（`/work/<名前>`）。主リポジトリとサブリポジトリのクローンはここに置く（session-project.ts） */
const CLONE_PATH = /^\/work\/[A-Za-z0-9._-]+$/;

/** コンテナの中の主リポジトリのクローンの場所と、`origin` の指すリポジトリ。読めなければ null */
export async function cloneOf(place: SessionPlace, signal?: AbortSignal): Promise<{ path: string; repository: string } | null> {
  const result = await place.run("sh")(["-c", 'printf %s "$ND_RELAY_CONTAINER_NAME"'], { timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  const name = result?.code === 0 ? result.stdout.trim() : "";
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const path = `/work/${name}`;
  const repository = await githubRepoOf(place.run("git"), path, signal);
  return repository === null ? null : { path, repository };
}

/**
 * コンテナの中で、`repository`（GitHub の owner/name）を指すクローンの場所。主リポジトリのクローンか、サブリポジトリのクローン（`/work/<名前>`）を見る。
 * 無ければ null
 */
export async function cloneFor(place: SessionPlace, repository: string, signal?: AbortSignal): Promise<{ path: string; repository: string } | null> {
  const main = await cloneOf(place, signal);
  if (main === null) return null;
  if (main.repository.toLowerCase() === repository.toLowerCase()) return main;
  const path = `/work/${repository.slice(repository.indexOf("/") + 1)}`;
  if (!CLONE_PATH.test(path)) return null;
  const found = await githubRepoOf(place.run("git"), path, signal);
  return found !== null && found.toLowerCase() === repository.toLowerCase() ? { path, repository: found } : null;
}

/** クローン（$1）の `.ndf/project.json`。無ければ何も出さない。コンテナの中で打てれば 0 で終わる */
const PROJECT = 'cat "$1/.ndf/project.json" 2> /dev/null || true';

/** クローンのチケットの管理先を、承認に付ける形にする（GitHub なら空）。コンテナの中で打てなければ、GitHub と取り違えないよう null */
async function trackerAt(place: SessionPlace, path: string, signal?: AbortSignal): Promise<Pick<PlaceApproval, "tracker"> | null> {
  const result = await place.run("sh")(["-c", PROJECT, "sh", path], { timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  if (result?.code !== 0) return null;
  const tracker = trackerOfProject(result.stdout);
  return tracker === null ? {} : { tracker };
}

/** 閉じた Issue の質問を取り下げるときの理由 */
const CLOSED_ASK_REASON = "対象の Issue が閉じた";
/** 開いていると読めた Issue を読み直すまでの長さ（ミリ秒）。キューの settled と同じく、GitHub の呼び出しの上限を使い切らないため */
const OPEN_RECHECK_MS = 5 * 60_000;
/** 開いていると読めた Issue（`<コンテナ> <クローンの場所>#<番号>`）と、読んだ時刻。nd ランタイムが回をまたいで持つ */
export type OpenIssues = Map<string, number>;

/**
 * 質問の Issue が閉じたか。キューの settled と同じく、質問を出したリポジトリのクローンの中の `gh issue view` で読む。
 * 閉じていれば真、開いているか読めなければ偽（読めない Issue の質問は今までどおり送る）
 */
async function isClosed(place: SessionPlace, path: string, issue: number, open: OpenIssues, nowMs: number, signal?: AbortSignal): Promise<boolean> {
  const key = `${place.container_id} ${path}#${issue}`;
  if (nowMs - (open.get(key) ?? Number.NEGATIVE_INFINITY) < OPEN_RECHECK_MS) return false;
  const result = await place.run("gh")(["issue", "view", String(issue), "--json", "state", "--jq", ".state"], { cwd: path, timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  const state = result?.code === 0 ? result.stdout.trim() : null;
  if (state === "OPEN") open.set(key, nowMs);
  return state === "CLOSED";
}

/**
 * 閉じた Issue についての質問を `ndf ask retract` で取り下げ、捌く者にも人にも送らない（decisions.md の「機械で決まるものはバトラーに回さない」）。
 * 取り下げられなくても送らず、次の回にまた取り下げる。残りの質問を返す
 */
async function dropClosedAsks(place: SessionPlace, mainPath: string, asks: readonly AskApproval[], open: OpenIssues, nowMs: number, signal?: AbortSignal): Promise<AskApproval[]> {
  const kept: AskApproval[] = [];
  for (const ask of asks) {
    const path = ask.repo ?? mainPath;
    const questionId = ask.material.ask?.question_id ?? ask.material.verify?.question_id;
    if (ask.about === null || questionId === undefined || !(path === mainPath || CLONE_PATH.test(path)) || !(await isClosed(place, path, ask.about, open, nowMs, signal))) {
      kept.push(ask);
      continue;
    }
    await retractAsk(place, path, questionId, CLOSED_ASK_REASON, signal);
  }
  return kept;
}

/** コンテナ 1 つのクローンで、`ndf run`・スーパーバイザー・`ndf ask` が待つものを並べて読む */
async function readWaiting(place: SessionPlace, path: string, signal?: AbortSignal) {
  const ndf = place.run("ndf");
  const [runs, askings, asks] = await Promise.all([readRunApprovals(ndf, path, signal), readSupervisorAskings(ndf, path, signal), readAsks(ndf, path, signal)]);
  return { runs, askings, asks };
}

/**
 * 動いているコンテナの承認。読めなかったコンテナは載せない（サーバーは前の依頼を保つ）。
 * 計画はマシンに 1 つで、同じマシンのコンテナは同じ計画を読む。サブリポジトリ（コンテナの中の、主リポジトリでないクローン）の項目は、
 * そのリポジトリを主リポジトリに持つコンテナがあればそちらに任せ、無ければ最初に読んだコンテナだけが登録する。同じ承認の依頼を 2 つにしない
 */
export async function readSessionApprovals(places: readonly SessionPlace[], signal?: AbortSignal, open: OpenIssues = new Map(), nowMs: number = createClock().epochMs()): Promise<PlaceApprovals[]> {
  return (await readSessionApprovalsOr(places, signal, open, nowMs)).places;
}

/** 承認を読めなかったコンテナと、その理由。`version` は `ndf supervisor --status` の形の版を知らない（NDF か nd ランタイムの更新が要る。#1608） */
export type UnreadPlace = { container_id: WaitingPlace["container_id"]; reason: "version" | "failed" };

/** readSessionApprovals と同じく読み、読めなかったコンテナ（クローンの無いコンテナは除く）を理由とともに添える */
export async function readSessionApprovalsOr(places: readonly SessionPlace[], signal?: AbortSignal, open: OpenIssues = new Map(), nowMs: number = createClock().epochMs()): Promise<{ places: PlaceApprovals[]; unread: UnreadPlace[] }> {
  // コンテナごとの `ndf` は、合わせて数秒かかる。コンテナの数だけ遅れないよう並べて読み、重なりを除くまとめは、渡された順に行う
  const clones = (
    await Promise.all(
      places.map(async (place) => {
        const clone = await cloneOf(place, signal);
        return clone === null ? [] : [{ place, clone, ...(await readWaiting(place, clone.path, signal)) }];
      }),
    )
  ).flat();
  const mains = new Set(clones.map(({ clone }) => clone.repository.toLowerCase()));
  const taken = new Set<string>();
  const out: PlaceApprovals[] = [];
  const unread: UnreadPlace[] = [];
  for (const { place, clone, runs, askings, asks } of clones) {
    if (runs === null || askings === null || askings === UNKNOWN_VERSION || asks === null) {
      // 待っている承認が無いと読まない。送らなければ、サーバーは前の依頼を保つ
      unread.push({ container_id: place.container_id, reason: askings === UNKNOWN_VERSION ? "version" : "failed" });
      continue;
    }
    // 回答の渡し方（reply・target）は答えるときに読み直すので、サーバーへ送る形（approvalRequest）には入れない
    // `ndf run` が待つ Issue は、スーパーバイザーも同じ承認を問うので、`ndf run` の依頼 1 つにする
    const waiting = new Set(runs.map(({ issue }) => issue));
    // 計画の行が `ndf ask` の質問を指すときは、質問が人に問うただ 1 つの元なので、計画の行を出さない。回答の後も、質問が残る間は出さない
    const asked = askings.flatMap(({ repo, ask, approval: { reply: _reply, target: _target, ...approval } }) => (ask === null || !asks.ids.has(ask) ? [{ repo, approval: { ...approval, source: "plan" as const } }] : []));
    // `ndf ask` の質問も計画と同じくマシンに 1 か所に置かれ、ほかのリポジトリの質問も並ぶ。どちらも項目の `repo` のリポジトリで登録する
    // 質問と検証依頼は PR を持たない（検証依頼は対象の Issue を指すが、承認するものではない）
    const waitingAsks = await dropClosedAsks(place, clone.path, asks.waiting, open, nowMs, signal);
    const questions = waitingAsks.map(({ repo, about: _about, ...ask }) => ({ repo, approval: { ...ask, pr: null, source: "ask" as const } }));
    const own = (items: typeof asked | typeof questions) => items.flatMap(({ repo, approval }) => (repo === null || repo === clone.path ? [approval] : []));
    const others = own(asked).filter(({ issue }) => issue === null || !waiting.has(issue));
    const main = [...runs.map((approval) => ({ ...approval, source: "run" as const })), ...others, ...own(questions)];
    const tracker = main.length === 0 ? {} : await trackerAt(place, clone.path, signal);
    if (tracker === null) {
      unread.push({ container_id: place.container_id, reason: "failed" });
      continue;
    }
    const subs = await subApprovals(place, clone.path, [...asked, ...questions], signal);
    const mine = subs.filter(({ repository, digest }) => !mains.has(repository.toLowerCase()) && !taken.has(`${repository.toLowerCase()} ${digest}`));
    for (const { repository, digest } of mine) taken.add(`${repository.toLowerCase()} ${digest}`);
    const { repository } = clone;
    out.push({ container_id: place.container_id, repository, approvals: [...main.map((approval) => ({ ...approval, repository, ...tracker })), ...mine] });
  }
  return { places: out, unread };
}

/**
 * 計画の項目と質問のうち、コンテナの中のサブリポジトリのクローンのもの。クローンの `origin` のリポジトリで登録する。
 * クローンでない場所と `origin` か管理先を読めない場所の項目は、主リポジトリで補わずに載せない（違うリポジトリの Issue を指すリンクにしない）
 */
async function subApprovals(place: SessionPlace, mainPath: string, items: readonly { repo: string | null; approval: Omit<PlaceApproval, "repository"> }[], signal?: AbortSignal): Promise<PlaceApproval[]> {
  const paths = [...new Set(items.flatMap(({ repo }) => (repo !== null && repo !== mainPath && CLONE_PATH.test(repo) ? [repo] : [])))];
  const out: PlaceApproval[] = [];
  for (const path of paths) {
    const repository = await githubRepoOf(place.run("git"), path, signal);
    const tracker = repository === null ? null : await trackerAt(place, path, signal);
    if (repository === null || tracker === null) continue;
    for (const { repo, approval } of items) if (repo === path) out.push({ ...approval, repository, ...tracker });
  }
  return out;
}

/** ハートビートに載せる、待っている承認の要約値 */
export const waitingPlaces = (places: readonly PlaceApprovals[]): WaitingPlace[] =>
  places.map(({ container_id, repository, approvals }) => ({ container_id, repository, digests: approvals.slice(0, WAITING_APPROVALS_MAX).map(({ digest }) => digest) }));

/** 承認 1 件を手元で見分ける値（コンテナと要約値） */
export const approvalKey = ({ container_id, digest }: { container_id: string; digest: string }): string => `${container_id} ${digest}`;

/** 拒まれた承認の印のうち、今も待っているものだけを残す（資料が変われば要約値も変わり、また送る） */
export function keepWaiting(rejected: Set<string>, places: readonly PlaceApprovals[]): void {
  const waiting = new Set(places.flatMap(({ container_id, approvals }) => approvals.map(({ digest }) => approvalKey({ container_id, digest }))));
  for (const key of rejected) if (!waiting.has(key)) rejected.delete(key);
}

/** コンテナのオーガナイザーとバトラーの会話の ID から、その役への対応 */
export type Askers = ReadonlyMap<string, "organizer" | "butler">;

/**
 * 依頼を出した者（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」、#1385）。`ndf run` の承認はワーカー、計画の行はレフェリー、
 * `ndf ask` の質問と検証依頼は、出した会話がそのコンテナのオーガナイザーかバトラーの会話（askers）ならその役、ほか（分からない・ワーカーやレフェリーの claude）はワーカー
 */
export const issuerOf = ({ source, asker }: Pick<PlaceApproval, "source" | "asker">, askers: Askers): ApprovalIssuer =>
  source === "run" ? "worker" : source === "plan" ? "referee" : ((asker == null ? undefined : askers.get(asker)) ?? "worker");

/** コンテナのオーガナイザーとバトラーの会話。分からなければ空 */
export type AskersOf = (containerId: string) => Askers;

/** サーバーが求めるセッションの承認のうち、今も待っていて、サーバーに拒まれていないものの最初の 1 件。出した者を添える */
export function sessionApprovalDue(wanted: readonly WantedApproval[], places: readonly PlaceApprovals[], rejected: ReadonlySet<string> = new Set(), askersOf: AskersOf = () => new Map()): ApprovalRequest | null {
  for (const { container_id, digest } of wanted) {
    // 拒まれた依頼は、資料が変わるまで飛ばし、後ろの依頼を止めない
    if (rejected.has(approvalKey({ container_id, digest }))) continue;
    const place = places.find((p) => p.container_id === container_id);
    const found = place?.approvals.find((a) => a.digest === digest);
    if (place === undefined || found === undefined) continue;
    // 質問を出した会話と行の元は手元だけで使い、サーバーへは送らない
    const { asker: _asker, source: _source, ...approval } = found;
    return { container_id, ...approval, issuer: issuerOf(found, askersOf(container_id)) };
  }
  return null;
}

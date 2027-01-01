import { type ApprovalRequest, UNREAD_REPOSITORIES_MAX, type UnreadRepositories, WAITING_APPROVALS_MAX, type WaitingPlace, type WantedApproval } from "@nd-factory/contracts/machine-endpoint";
import { type ApprovalIssuer, UNREAD_REASONS, type UnreadWaiting } from "@nd-factory/contracts/rows/decisions";
import { MALFORMED_ASKS_MAX, type MalformedAsk } from "@nd-factory/contracts/rows/local/malformed-asks";
import type { PlaceApproval, PlaceApprovals } from "@nd-factory/contracts/runtime-channel/sessions";
import { createClock } from "@nd-factory/core/clock";
import { retractAsk } from "./approval-triages.ts";
import type { CommandRunner } from "./command.ts";
import { githubRepoOf, OUTPUT_BROKEN, readRunWaits, readRunWaitsOr, readSupervisorAskings, type RunWaits, UNKNOWN_VERSION } from "./ndf-runs.ts";
import { type AskApproval, readAsks, tellRevisions } from "./session-asks.ts";
import { trackerOfProject } from "./session-queues.ts";

// セッションのコンテナの中で流した `ndf run` と `ndf supervisor` の、今待っている承認と、会話が `ndf ask` で出した質問を読む
// （docs/nd-factory/detail/decisions.md の「セッションの承認」「質問を会話の中で受ける」）

/**
 * 動いているセッションのコンテナ 1 つ。`run` は、コンテナの中でコマンドを打つ実行器を返す。
 * `status` は、主リポジトリの `--status` を、キューの読み取りと出力を共にして打つ実行器。無ければ `run` で打つ
 */
export type SessionPlace = { container_id: WaitingPlace["container_id"]; run: (command: string) => CommandRunner; status?: CommandRunner };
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

/** `/work` の下のクローンの場所を、1 行に 1 つ出す */
const CLONES = 'for git in /work/*/.git; do [ ! -e "$git" ] || printf "%s\\n" "${git%/.git}"; done';

/** コンテナの中の `/work` の下のクローンのうち、`known` でないものの場所。会話の中で clone した、プロジェクトに登録していないものも入る。読めなければ null */
async function otherClones(place: SessionPlace, known: string | null, signal?: AbortSignal): Promise<string[] | null> {
  const result = await place.run("sh")(["-c", CLONES], { timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  if (result?.code !== 0) return null;
  return result.stdout.split("\n").filter((path) => path.startsWith("/work/") && path !== known);
}

/**
 * コンテナの中で `repository` を指すクローンの場所のすべて。ディレクトリの名前がリポジトリの名前と違うものも入れ、名前どおりの場所（cloneFor）を先にする。
 * `complete` は、`/work` の下の一覧を読めて、ほかに無いと言えるか
 */
export async function clonePathsFor(place: SessionPlace, repository: string, signal?: AbortSignal): Promise<{ paths: string[]; complete: boolean }> {
  const named = await cloneFor(place, repository, signal);
  const listed = await otherClones(place, named?.path ?? null, signal);
  const origins = await Promise.all((listed ?? []).map(async (path) => ({ path, repository: await githubRepoOf(place.run("git"), path, signal) })));
  const others = origins.flatMap((clone) => (clone.repository?.toLowerCase() === repository.toLowerCase() ? [clone.path] : []));
  return { paths: [...(named === null ? [] : [named.path]), ...others], complete: listed !== null };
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

/** 出力が壊れていて、1 件も読めない */
const NO_WAITS = { waits: [], unknown: 0, releases: 0 };

type UnreadCounts = Partial<Record<UnreadWaiting["reason"], number>>;
/** 理由ごとの件数を、送る形にする。0 件の理由は載せない */
const unreadOf = (counts: UnreadCounts): UnreadWaiting[] =>
  UNREAD_REASONS.flatMap((reason) => {
    const count = counts[reason] ?? 0;
    return count > 0 ? [{ reason, count }] : [];
  });

/** 主リポジトリでないクローンの場所と、そこで `ndf run` が待つもの。`ndf run --status` を読めなければ null */
type OtherRuns = ReadonlyMap<string, RunWaits | null>;
/** `ndf run --status` を読めなかった、主リポジトリでないクローン。`repository` は `origin` の指すリポジトリで、分からなければ null。`why` は人へ見せる理由の文 */
type UnreadClone = { readonly path: string; readonly repository: string | null; readonly why: string };

/** 主リポジトリでないクローンごとに `ndf run --status` を読む。計画を通さず直に打った実行は、そのクローンの中でしか読めない（#3821）。クローンの一覧を読めなければ null */
async function readOtherRuns(place: SessionPlace, mainPath: string, signal?: AbortSignal): Promise<{ runs: OtherRuns; unread: UnreadClone[] } | null> {
  const paths = await otherClones(place, mainPath, signal);
  if (paths === null) return null;
  const reads = paths.map(async (path) => {
    const { waits, why } = await readRunWaitsOr(place.run("ndf"), path, signal);
    if (why === null) return { path, runs: waits, unread: [] };
    return { path, runs: null, unread: [{ path, repository: await githubRepoOf(place.run("git"), path, signal), why }] };
  });
  const clones = await Promise.all(reads);
  return { runs: new Map(clones.map(({ path, runs }) => [path, runs])), unread: clones.flatMap(({ unread }) => unread) };
}

/** コンテナ 1 つで、主リポジトリのクローンの `ndf run`・スーパーバイザー・`ndf ask` と、ほかのクローンの `ndf run` が待つものを並べて読む */
async function readWaiting(place: SessionPlace, path: string, signal?: AbortSignal) {
  const ndf = place.run("ndf");
  const status = place.status ?? ndf;
  const [runs, askings, asks, others] = await Promise.all([readRunWaits(status, path, signal), readSupervisorAskings(status, path, signal), readAsks(ndf, path, signal), readOtherRuns(place, path, signal)]);
  return { runs, askings, asks, otherRuns: others?.runs ?? null, unreadClones: others?.unread ?? [] };
}

/** 読めなかったクローンのリポジトリの名前。無いか、名前の分からないクローンがあるか、送る上限を超えれば undefined（どのリポジトリが読めていないかを言い切れない） */
function repositoriesOf(clones: readonly UnreadClone[]): string[] | undefined {
  const names = new Set<string>();
  for (const { repository } of clones) {
    if (repository === null) return undefined;
    names.add(repository);
  }
  return names.size === 0 || names.size > UNREAD_REPOSITORIES_MAX ? undefined : [...names];
}

/** 同じリポジトリの同じ Issue を `ndf run` と計画の両方が待てば、`ndf run` の 1 件だけにする。スーパーバイザーも同じ承認を問うためである。同じリポジトリのクローンが 2 つあっても 1 件にする */
function onePerIssue(approvals: readonly PlaceApproval[]): PlaceApproval[] {
  const keyOf = ({ repository, issue }: PlaceApproval): string => `${repository.toLowerCase()}#${issue}`;
  const runs = new Map<string, PlaceApproval>();
  for (const approval of approvals) if (approval.source === "run" && !runs.has(keyOf(approval))) runs.set(keyOf(approval), approval);
  return approvals.filter((approval) => approval.source === "ask" || approval.issue === null || (runs.get(keyOf(approval)) ?? approval) === approval);
}

type Waiting = Awaited<ReturnType<typeof readWaiting>>;
/** 主リポジトリのクローンの 3 つの待ちを、どれも読めた。中身が壊れていることはある（OUTPUT_BROKEN） */
type WholeWaiting = Waiting & { runs: Exclude<Waiting["runs"], null>; askings: Exclude<Waiting["askings"], typeof UNKNOWN_VERSION | null>; asks: Exclude<Waiting["asks"], null> };
const isReadWhole = (waiting: Waiting): waiting is WholeWaiting => waiting.runs !== null && waiting.askings !== null && waiting.askings !== UNKNOWN_VERSION && waiting.asks !== null;

/** `ndf run` が待つ承認を、主リポジトリの分とほかのクローンの分に分けて返す。unknown は、一覧に出せない待ちの数 */
function runItemsOf(mainPath: string, { runs, askings, otherRuns }: WholeWaiting) {
  const main: RunWaits = runs === OUTPUT_BROKEN ? NO_WAITS : runs;
  const others = [...(otherRuns ?? [])].flatMap(([path, read]) => (read === null ? [] : [{ path, read }]));
  // `ndf run` のリリースの承認は計画の行として出す。計画が受け持たなければ、一覧に出せない待ちとして数える（計画の出力が壊れていれば output_broken が知らせる）
  const unknownReleases = (path: string, { releases }: RunWaits): number => (askings === OUTPUT_BROKEN || askings.takesRelease(path) ? 0 : releases);
  return {
    main: main.waits.map((approval) => ({ ...approval, source: "run" as const })),
    others: others.flatMap(({ path, read }) => read.waits.map((approval) => ({ repo: path, approval: { ...approval, source: "run" as const } }))),
    unknown: [{ path: mainPath, read: main }, ...others].reduce((sum, { path, read }) => sum + read.unknown + unknownReleases(path, read), 0),
  };
}

/**
 * 計画の行のうち、人に問うもの。計画の行が `ndf ask` の質問を指すときは、質問が人に問うただ 1 つの元なので、計画の行を出さない。回答の後も、質問が残る間は出さない。
 * `ndf run` か質問の出力が壊れていて、同じものを問うか分からない計画の行も、二重に問わないよう出さない（壊れたことは unread で知らせる）
 */
function planItemsOf({ askings, asks }: WholeWaiting) {
  const { waits, unknown } = askings === OUTPUT_BROKEN ? NO_WAITS : askings;
  // 回答の渡し方（reply・target）は答えるときに読み直すので、サーバーへ送る形（approvalRequest）には入れない
  const items = waits.flatMap(({ repo, ask, approval: { reply: _reply, target: _target, ...approval } }) => (ask === null || (asks !== OUTPUT_BROKEN && !asks.ids.has(ask)) ? [{ repo, approval: { ...approval, source: "plan" as const } }] : []));
  return { items, unknown };
}

/** コンテナ 1 つの承認。主リポジトリの管理先を読めなければ null */
async function placeApprovalsOf(place: SessionPlace, clone: { path: string; repository: string }, waiting: WholeWaiting, open: OpenIssues, nowMs: number, signal?: AbortSignal): Promise<PlaceApprovals | null> {
  const { runs, askings, otherRuns, unreadClones } = waiting;
  const asks = waiting.asks === OUTPUT_BROKEN ? { waiting: [], malformed: [], unknown: 0 } : waiting.asks;
  const run = runItemsOf(clone.path, waiting);
  const plan = planItemsOf(waiting);
  // `ndf ask` の質問も計画と同じくコンテナに 1 か所に置かれ、ほかのリポジトリの質問も並ぶ。どちらも項目の `repo` のリポジトリで登録する
  // 質問と検証依頼は PR を持たない（検証依頼は対象の Issue を指すが、承認するものではない）
  const openAsks = await dropClosedAsks(place, clone.path, asks.waiting, open, nowMs, signal);
  const waitingAsks = await tellRevisions(place.run("ndf"), clone.path, openAsks, signal);
  const questions = waitingAsks.map(({ repo, about: _about, ...ask }) => ({ repo, approval: { ...ask, pr: null, source: "ask" as const } }));
  const own = (items: typeof plan.items | typeof questions) => items.flatMap(({ repo, approval }) => (repo === null || repo === clone.path ? [approval] : []));
  const planned = own(plan.items).filter(({ issue }) => issue === null || runs !== OUTPUT_BROKEN);
  const plannedElsewhere = plan.items.filter(({ repo, approval: { issue } }) => issue === null || (otherRuns !== null && (repo === null || otherRuns.get(repo) !== null)));
  const main = [...run.main, ...planned, ...own(questions)];
  const tracker = main.length === 0 ? {} : await trackerAt(place, clone.path, signal);
  if (tracker === null) return null;
  const subs = await subApprovals(place, clone.path, [...run.others, ...plannedElsewhere, ...questions], signal);
  const { repository } = clone;
  // 読めなかったクローンのほかに、載せられなかったもの。どのリポジトリのものか分からないので、1 つでもあれば名前で絞らない
  const missing = {
    ...subs.unread,
    output_broken: [runs, askings, waiting.asks].filter((read) => read === OUTPUT_BROKEN).length + (otherRuns === null ? 1 : 0),
    item_unknown: run.unknown + plan.unknown + asks.unknown,
  };
  const unreadNames = unreadOf(missing).length === 0 ? repositoriesOf(unreadClones) : undefined;
  return {
    container_id: place.container_id,
    repository,
    approvals: onePerIssue([...main.map((approval) => ({ ...approval, repository, ...tracker })), ...subs.approvals]),
    unread: unreadOf({ ...missing, output_broken: missing.output_broken + unreadClones.length }),
    ...(unreadNames === undefined ? {} : { unread_repositories: unreadNames }),
    ...(asks.malformed.length === 0 ? {} : { malformed: asks.malformed }),
  };
}

/**
 * 動いているコンテナの承認。まるごと読めなかったコンテナは載せない（サーバーは前の依頼を保つ）。一部だけ読めなければ、読めた分に理由と件数（`unread`）を添える（#3609）。
 * 計画と質問はセッションのコンテナごとに別なので、サブリポジトリ（コンテナの中の、主リポジトリでないクローン）の項目も、それを待つコンテナが登録する。
 * ほかのコンテナの主リポジトリや計画を理由に外すと、サーバーは待ちが解けたとみなして依頼を取り消す（#3539）
 */
export async function readSessionApprovals(places: readonly SessionPlace[], signal?: AbortSignal, open: OpenIssues = new Map(), nowMs: number = createClock().epochMs()): Promise<PlaceApprovals[]> {
  return (await readSessionApprovalsOr(places, signal, open, nowMs)).places;
}

/** 承認を読めなかったコンテナと、その理由。`version` は `ndf supervisor --status` の形の版を知らない（NDF か nd ランタイムの更新が要る。#1608） */
export type UnreadPlace = { container_id: WaitingPlace["container_id"]; reason: "version" | "failed" };

/** readSessionApprovals と同じく読み、読めなかったコンテナ（クローンの無いコンテナは除く）と、載せたコンテナの中の読めなかったクローンを、理由とともに添える */
export async function readSessionApprovalsOr(places: readonly SessionPlace[], signal?: AbortSignal, open: OpenIssues = new Map(), nowMs: number = createClock().epochMs()): Promise<{ places: PlaceApprovals[]; unread: UnreadPlace[]; unreadClones: UnreadClone[] }> {
  // コンテナごとの `ndf` は、合わせて数秒かかる。コンテナの数だけ遅れないよう並べて読む
  const clones = (
    await Promise.all(
      places.map(async (place) => {
        const clone = await cloneOf(place, signal);
        return clone === null ? [] : [{ place, clone, ...(await readWaiting(place, clone.path, signal)) }];
      }),
    )
  ).flat();
  const out: PlaceApprovals[] = [];
  const unread: UnreadPlace[] = [];
  const allUnreadClones: UnreadClone[] = [];
  for (const { place, clone, ...waiting } of clones) {
    if (!isReadWhole(waiting)) {
      // 待っている承認が無いと読まない。送らなければ、サーバーは前の依頼を保つ
      unread.push({ container_id: place.container_id, reason: waiting.askings === UNKNOWN_VERSION ? "version" : "failed" });
      continue;
    }
    const approvals = await placeApprovalsOf(place, clone, waiting, open, nowMs, signal);
    if (approvals === null) {
      unread.push({ container_id: place.container_id, reason: "failed" });
      continue;
    }
    allUnreadClones.push(...waiting.unreadClones);
    out.push(approvals);
  }
  return { places: out, unread, unreadClones: allUnreadClones };
}

/**
 * 主リポジトリでないクローンの `ndf run` の承認と、計画の項目と質問のうち、そのクローンのもの。クローンの `origin` のリポジトリで登録する。
 * クローンでない場所と `origin` か管理先を読めない場所の項目は、主リポジトリで補わずに載せない（違うリポジトリの Issue を指すリンクにしない）。
 * `origin` か管理先を読めない場所の項目は、理由ごとに数える
 */
async function subApprovals(place: SessionPlace, mainPath: string, items: readonly { repo: string | null; approval: Omit<PlaceApproval, "repository"> }[], signal?: AbortSignal): Promise<{ approvals: PlaceApproval[]; unread: UnreadCounts }> {
  const paths = [...new Set(items.flatMap(({ repo, approval }) => (repo !== null && repo !== mainPath && (approval.source === "run" || CLONE_PATH.test(repo)) ? [repo] : [])))];
  const approvals: PlaceApproval[] = [];
  const unread = { origin_unreadable: 0, tracker_unreadable: 0 };
  for (const path of paths) {
    const here = items.flatMap(({ repo, approval }) => (repo === path ? [approval] : []));
    const repository = await githubRepoOf(place.run("git"), path, signal);
    if (repository === null) {
      unread.origin_unreadable += here.length;
      continue;
    }
    const tracker = await trackerAt(place, path, signal);
    if (tracker === null) {
      unread.tracker_unreadable += here.length;
      continue;
    }
    approvals.push(...here.map((approval) => ({ ...approval, repository, ...tracker })));
  }
  return { approvals, unread };
}

/** ハートビートに載せる、待っている承認の要約値と、全部を載せたか。上限で切った分も、載せられなかったものに数える */
export const waitingPlaces = (places: readonly PlaceApprovals[]): WaitingPlace[] =>
  places.map(({ container_id, repository, approvals, unread }) => {
    const missing = [...unread, ...unreadOf({ limit_exceeded: approvals.length - WAITING_APPROVALS_MAX })];
    return { container_id, repository, digests: approvals.slice(0, WAITING_APPROVALS_MAX).map(({ digest }) => digest), complete: missing.length === 0, ...(missing.length === 0 ? {} : { unread: missing }) };
  });

/** ハートビートに載せる、読めなかったリポジトリを名前で絞れるコンテナ（#3868）。上限で切ったコンテナは、切った分のリポジトリを言わないので載せない */
export const unreadRepositories = (places: readonly PlaceApprovals[]): UnreadRepositories[] =>
  places.flatMap(({ container_id, approvals, unread_repositories: repositories }) => (repositories === undefined || approvals.length > WAITING_APPROVALS_MAX ? [] : [{ container_id, repositories }]));

/** ハートビートに載せる、形に合わない質問と検証依頼。上限を超えた分は、先のものが直ってから載る */
export const malformedAsks = (places: readonly PlaceApprovals[]): MalformedAsk[] =>
  places.flatMap(({ container_id, malformed = [] }) => malformed.map(({ question_id, kind, fields }) => ({ container_id, question_id, kind, fields }))).slice(0, MALFORMED_ASKS_MAX);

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

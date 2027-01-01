import { type WithheldReason, withheldReasonOf } from "@nd-factory/contracts/answerable";
import { type ApprovalMaterial, type ApprovalRow, isHeld, PULL_TITLE_MAX } from "@nd-factory/contracts/rows/decisions";
import { REPOSITORY_UNREGISTERED } from "@nd-factory/contracts/reasons";
import type { RefusalCause } from "@nd-factory/contracts/refusal";
import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readMachine } from "../machines/rows.ts";
import type { GithubApp } from "../projects/github-app.ts";
import { type Loaded, repositoriesOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/flags.ts";
import { readMaterial } from "./material.ts";
import { disconnectionsOfRow, isOpenToAnswer, isQuestion, isWaitOf, openRows, sessionWaits, startOf, stateOf } from "./waiting.ts";

// 依頼を人が今答えられるか（docs/nd-factory/detail/decisions.md の「人が今答えられるものだけを出す」）。
// 一覧（approvals.list）・待つ数・詳細・通知が、どれもここを通って同じ判定（contracts の withheldReasonOf）を使う

type Github = GithubApp | null;
/** 依頼が人を待っているかを決めるのに要る部品。flags の無い関数では、どのトグルも Off とする */
export type AwaitDeps = { readonly db: Db; readonly flags?: Pick<FeatureFlags, "isOn">; readonly reads?: AwaitReads };
/** 依頼ごとに読む行の読み手。渡さなければ、依頼ごとに読む */
export type AwaitReads = { readonly sessionWaits: typeof sessionWaits; readonly disconnectionsOfRow: typeof disconnectionsOfRow; readonly repositoriesOf: typeof repositoriesOf };
type PullRequestNow = Exclude<Awaited<ReturnType<GithubApp["pullRequest"]>>, null | "unreadable">;

/** 同じ ID（の組）の読みを 1 度にまとめる */
function once<const Ids extends readonly string[], T>(read: (db: Db, ...ids: Ids) => Promise<T>): (db: Db, ...ids: Ids) => Promise<T> {
  const held = new Map<string, Promise<T>>();
  return (db, ...ids) => {
    const key = ids.join("/");
    const rows = held.get(key) ?? read(db, ...ids);
    held.set(key, rows);
    return rows;
  };
}

/** 登録したリポジトリだけを、プロジェクトごとに 1 度にまとめる読み手。待ちの印は書き込みで変わるので、ハートビートはこちらを使う */
export const sharedRepositoryReads = (): AwaitReads => ({ sessionWaits, disconnectionsOfRow, repositoriesOf: once((db: Db, projectId: string) => repositoriesOf(db, projectId)) });

/** 1 回の要求の中だけで使う読み手。待ちの印とマシンの行は PC ごと、リポジトリはプロジェクトごとに 1 度だけ読む（どの依頼も、同じ区切りの小さい行を読むため） */
export function sharedAwaitReads(): AwaitReads {
  const openOf = once((db: Db, machineId: string) => openRows(db, machineId));
  const machineOf = once((db: Db, ownerId: Id<"usr">, machineId: Id<"mch">) => readMachine(db, ownerId, machineId));
  return {
    ...sharedRepositoryReads(),
    sessionWaits: async (db, row) => (row.origin === undefined ? null : ((await openOf(db, row.origin.machine_id)).find((open) => isWaitOf(open.row, row)) ?? null)),
    disconnectionsOfRow: (db, row, nowMs) => disconnectionsOfRow(db, row, nowMs, machineOf),
  };
}

/** 依頼の Pull Request があるリポジトリ。廃止したスプリントの依頼は置き場を持たないので、Issue のリポジトリを使う */
export const repositoryOf = (row: Pick<ApprovalRow, "origin" | "issue">): string | undefined => row.origin?.repository ?? row.issue?.split("#")[0];

/** プロジェクトに登録したリポジトリのうち、名前（owner/name）が同じもの。大文字と小文字は見分けない */
export const registeredOf = async (db: Db, projectId: string, name: string, read = repositoriesOf) => (await read(db, projectId)).find((r) => r.row.github_repo.toLowerCase() === name.toLowerCase()) ?? null;

/** リポジトリの登録を待たせる理由と、次にすること */
export const HOLD_CAUSE = { result: "held", reason: REPOSITORY_UNREGISTERED, next: "register" } as const satisfies RefusalCause;
export const HOLD = { ...HOLD_CAUSE, reason: REPOSITORY_UNREGISTERED.code } as const;
export type Hold = typeof HOLD;

/**
 * 依頼へ答えるのに要る、リポジトリの登録の行。今は登録されていなければ null、登録が要らない依頼では undefined。
 * 登録が要るのは、登録していないリポジトリで出した（持ち主だけが読める）、待っている承認だけで、質問と検証依頼には要らない（#3493）
 */
export async function registrationOf(db: Db, row: ApprovalRow, read = repositoriesOf): Promise<Loaded<RepositoryRow> | null | undefined> {
  const name = repositoryOf(row);
  if (row.owner_only !== true || isQuestion(row.gate) || stateOf(row) !== "waiting" || name === undefined) return undefined;
  return registeredOf(db, row.project_id, name, read);
}

/** 依頼を待たせているか。行には書かず、読むたびに今の登録から決める。登録すると、出し直さずに回答できるようになる */
export const holdOf = async (db: Db, row: ApprovalRow, read = repositoriesOf): Promise<Hold | null> => ((await registrationOf(db, row, read)) === null ? HOLD : null);

/** 登録すれば人が答えられるようになる依頼か。登録しても進まない依頼（確かめられない依頼と、出した実行がもう待っていない依頼）は null。waiting は notWaitedOf と同じ */
export async function actionableHoldOf({ db, reads }: AwaitDeps, row: ApprovalRow, waiting: readonly ApprovalRow[]): Promise<Hold | null> {
  const hold = isOpenToAnswer(row) ? await holdOf(db, row, reads?.repositoriesOf) : null;
  return hold === null || (await notWaitedOf(db, row, waiting, reads?.sessionWaits)) !== null ? null : hold;
}

/** Issue の Pull Request の今の値。要約値に入れないので、読むたびに GitHub へ聞く。読めなければ github は null */
export async function pullRequestOf(github: Pick<GithubApp, "pullRequest"> | null, db: Db, projectId: string, name: string, number: number, read = repositoriesOf) {
  const url = `https://github.com/${name}/pull/${number}`;
  const repository = await registeredOf(db, projectId, name, read);
  if (repository === null || github === null) return { url, github: null };
  try {
    const found = await github.pullRequest(repository.row.installation_id, repository.row.github_repo, number);
    return { url, github: found === "unreadable" ? null : found };
  } catch {
    return { url, github: null };
  }
}

/** 依頼の Pull Request と、資料の含む Pull Request のうち同じリポジトリのものの、今のタイトル（番号の順は依頼の PR が先）。読めなければ空 */
export async function pullTitlesOf(github: Github, db: Db, projectId: string, name: string, pr: number | undefined, material: Pick<ApprovalMaterial, "merge"> | null) {
  const prefix = `https://github.com/${name.toLowerCase()}/pull/`;
  const included = (material?.merge?.pulls ?? []).flatMap((line) => (line.toLowerCase().startsWith(prefix) && /^[1-9]\d*$/.test(line.slice(prefix.length)) ? [Number(line.slice(prefix.length))] : []));
  const numbers = [...new Set([...(pr === undefined ? [] : [pr]), ...included])];
  const repository = numbers.length === 0 || github === null ? null : await registeredOf(db, projectId, name);
  if (repository === null || github === null) return [];
  try {
    const found = await github.pullTitles(repository.row.installation_id, repository.row.github_repo, numbers);
    return found === "unreadable" ? [] : numbers.flatMap((number) => (found.has(number) ? [{ number, title: (found.get(number) ?? "").slice(0, PULL_TITLE_MAX) }] : []));
  } catch {
    // タイトルが読めなくても、資料は番号のリンクで読める
    return [];
  }
}

/** 依頼の Issue の今の題。GitHub のほかの管理先の Issue・登録していないリポジトリ・閉じた Issue・読めないときは undefined */
export async function issueTitleOf(github: Github, db: Db, { project_id, issue, tracker }: Pick<ApprovalRow, "project_id" | "issue" | "tracker">): Promise<string | undefined> {
  const [name = "", number] = issue?.split("#") ?? [];
  if (github === null || number === undefined || tracker !== undefined) return undefined;
  const repository = await registeredOf(db, project_id, name);
  if (repository === null) return undefined;
  try {
    const found = await github.openIssue(repository.row.installation_id, repository.row.github_repo, Number(number));
    return found === null || found === "unreadable" ? undefined : found.title;
  } catch {
    // 題が読めなくても、番号で示せるので、通知を止めない
    return undefined;
  }
}

/** 依頼の行のほかから読む、判定の材料。elsewhere は handledElsewhereOf の結果、pull は PR を持つ依頼の資料の先頭（無ければ null）と PR の今の値（読めなければ null） */
type RequestFacts = {
  readonly hold: Hold | null;
  readonly waited: boolean;
  readonly elsewhere: Elsewhere | null;
  readonly pull: { readonly asked_head: string | null; readonly now: PullRequestNow | null } | null;
};
/** 行だけで決まる理由を見るときの材料。まだ読んでいないものは、どれも妨げないとする */
const ROW_ONLY: RequestFacts = { hold: null, waited: true, elsewhere: null, pull: null };

/** 依頼を人に出さない理由。今答えられれば null */
export const requestWithheldReason = (row: ApprovalRow, { hold, waited, elsewhere, pull }: RequestFacts): WithheldReason | null =>
  withheldReasonOf({
    kind: "request",
    settled: stateOf(row) !== "waiting",
    unconfirmed: row.unconfirmed !== undefined,
    unregistered: hold !== null,
    waited,
    held: elsewhere === "held",
    in_acceptance_test: elsewhere === "in_acceptance_test",
    pull,
  });

/**
 * 同じセッションが出した同じ承認か。別のセッションの依頼は、同じ PR でもそれぞれが答えを待つので、違う承認とする（#3558）。PR を持つ依頼は同じリポジトリの同じ PR の同じ区分、PR を持たない依頼は同じ区分の同じ資料（要約値）。
 * 持ち主だけが読める依頼は、同じ持ち主の依頼とだけ比べる（ほかの人の依頼を取り消さず、あることも伝えない）
 */
const sameRequest = (a: ApprovalRow, b: ApprovalRow): boolean =>
  a.project_id === b.project_id &&
  a.origin?.container_id === b.origin?.container_id &&
  a.gate === b.gate &&
  ((a.owner_only !== true && b.owner_only !== true) || a.origin?.owner_id === b.origin?.owner_id) &&
  (a.pr === undefined ? b.pr === undefined && a.material_digest === b.material_digest : a.pr === b.pr && repositoryOf(a)?.toLowerCase() === repositoryOf(b)?.toLowerCase());

/**
 * 依頼を出した実行がもう待っていない理由。待っていれば null（#1181）。not_waiting は待ちの行が無い（コンテナが止まった・計画を移したなど）、
 * replaced は同じ承認を同じセッションが後から別の依頼で出し直し、そちらを待っている（前の依頼へ答えても、待つ実行へは届かない）。
 * waiting は同じプロジェクトの待っている依頼で、後から出し直した依頼を探す
 */
export async function notWaitedOf(db: Db, row: ApprovalRow, waiting: readonly ApprovalRow[], read = sessionWaits): Promise<"not_waiting" | "replaced" | null> {
  if ((await read(db, row)) === null) return "not_waiting";
  const newer = waiting.filter((other) => other.approval_id > row.approval_id && sameRequest(other, row));
  const waits = await Promise.all(newer.map((other) => read(db, other)));
  return waits.some((open) => open !== null) ? "replaced" : null;
}

type Elsewhere = Extract<WithheldReason, "held" | "in_acceptance_test">;
/**
 * ここに出さずに、ほかの所で受け持っている依頼なら、その理由。held はバトラーかオーガナイザーが捌いているもの、in_acceptance_test は人が始めた受け入れテストの検証依頼
 * （受け入れテストの詳細で答える。docs/nd-factory/human-checks.md の「人の番」）。トグルが Off の間はその詳細が無いので、始めた記録があっても外さない
 */
export async function handledElsewhereOf({ db, flags, reads }: AwaitDeps, row: ApprovalRow, nowMs: number): Promise<Elsewhere | null> {
  if (isHeld(row, nowMs, await (reads?.disconnectionsOfRow ?? disconnectionsOfRow)(db, row, nowMs))) return "held";
  if ((await startOf(db, row, nowMs)) === null || row.origin === undefined) return null;
  return (await flags?.isOn("acceptance_tests", row.origin.owner_id)) === true ? "in_acceptance_test" : null;
}

/** GitHub を読まずに分かる分だけの、依頼を人に出さない理由。引数は awaitsPerson と同じ。先の理由で決まれば、後の材料を読まない */
async function withheldBeforePull(deps: AwaitDeps, row: ApprovalRow, waiting: readonly ApprovalRow[], nowMs: number): Promise<WithheldReason | null> {
  const byRow = requestWithheldReason(row, ROW_ONLY);
  if (byRow !== null) return byRow;
  const hold = await holdOf(deps.db, row, deps.reads?.repositoriesOf);
  if (hold !== null) return requestWithheldReason(row, { ...ROW_ONLY, hold });
  const waited = (await notWaitedOf(deps.db, row, waiting, deps.reads?.sessionWaits)) === null;
  return requestWithheldReason(row, { ...ROW_ONLY, waited, elsewhere: await handledElsewhereOf(deps, row, nowMs) });
}

/**
 * GitHub を読まずに分かる分だけで、依頼が人の答えを待っているか。待っていない依頼と、確かめられない依頼と、リポジトリの登録を待たせている依頼（holdOf）と、ほかの所で受け持っている依頼（handledElsewhereOf）は偽。
 * PR を持つ依頼が今答えられるか（先頭と CI）は answerableNow が決める。waiting は notWaitedOf と同じ。
 * nowMs は今の時刻で、捌く者を待つ期限と比べる（読むたびに比べるので、期限を過ぎた依頼は見張りなしに人へ出る）
 */
export const awaitsPerson = async (deps: AwaitDeps, row: ApprovalRow, waiting: readonly ApprovalRow[], nowMs: number): Promise<boolean> => (await withheldBeforePull(deps, row, waiting, nowMs)) === null;

/**
 * 依頼を今、人に出さない理由（今答えられれば null）と、読んだ PR の先頭（読まなかったか読めなければ null）。PR を持つ依頼だけ GitHub を読む。
 * 資料は、先頭（asked_head）を持たない前の行でだけ読む。引数は awaitsPerson と同じ
 */
export async function withheldNow(deps: AwaitDeps & { readonly github: Pick<GithubApp, "pullRequest"> | null }, row: ApprovalRow, waiting: readonly ApprovalRow[], nowMs: number): Promise<{ readonly reason: WithheldReason | null; readonly head: string | null }> {
  const { db, github } = deps;
  const before = await withheldBeforePull(deps, row, waiting, nowMs);
  if (before !== null || row.pr === undefined) return { reason: before, head: null };
  const repository = repositoryOf(row);
  const askedHead = async (): Promise<string | null> => (row.asked_head === undefined ? ((await readMaterial(db, row.approval_id)).merge?.head ?? null) : row.asked_head);
  const [asked, pull] = await Promise.all([askedHead(), repository === undefined ? null : pullRequestOf(github, db, row.project_id, repository, row.pr, deps.reads?.repositoriesOf)]);
  const now = pull?.github ?? null;
  return { reason: requestWithheldReason(row, { ...ROW_ONLY, pull: { asked_head: asked, now } }), head: now?.head_sha ?? null };
}

/** 依頼を今、人に出さない理由。今答えられれば null。引数は awaitsPerson と同じ */
export const withheldReasonNow = async (...args: Parameters<typeof withheldNow>): Promise<WithheldReason | null> => (await withheldNow(...args)).reason;

/** 待っている依頼を、人が今答えられるか。出さない理由が無いことと同じ。引数は awaitsPerson と同じ */
export const answerableNow = async (...args: Parameters<typeof withheldReasonNow>): Promise<boolean> => (await withheldReasonNow(...args)) === null;

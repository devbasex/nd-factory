import type { ListRow } from "../../app/operations.ts";
import type { QueueEntry } from "./queue-view.ts";

// 受け入れテスト（#2522。docs/nd-factory/human-checks.md の「進捗のカード」「詳細」）の、カードと「マージ後の確認」への分け方と並びと、詳細に出す 1 件の選び方

/** リポジトリ 1 つの一覧 */
export type AcceptanceList = ListRow<"acceptance_tests.list">;
type ListedTest = AcceptanceList["tests"][number];
export type AcceptancePlace = ListedTest["environment"]["place"];
type Waiting = NonNullable<ListedTest["waiting"]>;

/** 始めたテストの様子。並びは、カードに出す順 */
const STATES = ["turn", "failed", "running", "sending", "elsewhere", "dropping"] as const;
type AcceptanceState = (typeof STATES)[number];
/** 行える場所。並びは、始めていないテストを出す順 */
export const PLACES = ["phone", "pc_browser", "os_device", "permission", "occasion", "unspecified"] as const satisfies readonly AcceptancePlace[];
/** 待っているものの段。並びは進む順で、待つ理由は、最初に済んでいない 1 つだけを出す */
const WAITS = ["release", "delivery", "ai_check"] as const satisfies readonly Waiting["for"][];

/** カードと詳細に出す 1 件。行の ID も Issue の番号も、リポジトリが違えば同じになりうるので、リポジトリを付ける。state は始めていなければ null */
export type AcceptanceTest = ListedTest & { readonly github: string; readonly state: AcceptanceState | null };

/** 始めたテストの今の様子。始めていなければ null。sessionId は進捗を出しているセッション */
function stateOf({ started, delivery, approval_id }: ListedTest, sessionId: string): AcceptanceState | null {
  if (started === null) return null;
  if (started.kind === "test" && approval_id !== null) return "turn";
  if (started.session_id !== sessionId) return "elsewhere";
  if (delivery?.state === "failed") return "failed";
  if (delivery?.state !== "delivered") return "sending";
  return started.kind === "drop" ? "dropping" : "running";
}

/** 「テスト開始」を押さずに、オーガナイザーが検証依頼で頼んだテスト。答えは「承認待ち・問い合わせ」で受けるので、カードから外す */
export const isAskedElsewhere = ({ started, approval_id }: ListedTest): boolean => approval_id !== null && started?.kind !== "test";
/** カードに出すか。リリース・届くこと・AI の確認を待つものは出さない。始めたテストは、後から待つものができても残す */
const isListed = (test: ListedTest): boolean => !isAskedElsewhere(test) && (test.waiting === null || test.started !== null);

/** 一覧のテストに、リポジトリと今の様子を付ける */
const testsOf = ({ github, session_id, tests }: AcceptanceList): AcceptanceTest[] => tests.map((test) => ({ ...test, github, state: stateOf(test, session_id) }));

/**
 * 詳細に出すテスト。行の ID はリポジトリが違えば同じになりうるので、リポジトリ（repo）も合うものだけを返す。
 * repo の無い URL では、その ID のテストが 1 つだけのときに返し、2 つ以上なら別のテストを開かないよう null にする
 */
export function testAt(lists: readonly AcceptanceList[], { repo, id }: { repo: string | null; id: string | null }): AcceptanceTest | null {
  const [test, ...others] = lists
    .filter(({ github }) => repo === null || github.toLowerCase() === repo.toLowerCase())
    .flatMap(testsOf)
    .filter(({ test_id }) => test_id === id);
  return test !== undefined && others.length === 0 ? test : null;
}

/** カードに出すテストを、出す順に。始めたもの（あなたの番が先）、始めていないものは行える場所の順、その中は Issue の番号の小さい順 */
export function listedTests(lists: readonly AcceptanceList[]): AcceptanceTest[] {
  const rankOf = ({ state, environment }: AcceptanceTest): number => (state === null ? STATES.length + PLACES.indexOf(environment.place) : STATES.indexOf(state));
  return lists
    .flatMap(testsOf)
    .filter(isListed)
    .sort((a, b) => rankOf(a) - rankOf(b) || a.issue - b.issue || a.github.localeCompare(b.github));
}

/** 「マージ後の確認」の行に添える、受け入れテストの前に待っているもの。next は、済むと受け入れテストが出るか（始めたテストだけなら偽） */
export type AcceptanceWait = { for: Waiting["for"]; note: string | null; next: boolean };
/** 進捗の行に対する受け入れテスト。listed は、待っているものが無く、受け入れテストのカードだけに出す行 */
export type EntryAcceptance = { kind: "waiting"; wait: AcceptanceWait } | { kind: "listed" } | null;

/**
 * 進捗の行の Issue に残る受け入れテストの様子。無ければ null。github は行のリポジトリ。確認の Issue の行は、確かめる元の Issue のテストも見る。
 * AI の確認が残る元の Issue にテストが無いこともあるので、確認の Issue は、人の確認だけが残るか、どの元の Issue にもテストがあるときだけ listed にする
 */
export function acceptanceOf(lists: readonly AcceptanceList[], { issue, verifies, group }: Pick<QueueEntry, "issue" | "verifies" | "group">, github: string | null): EntryAcceptance {
  if (issue === null || github === null) return null;
  const own = lists.filter((list) => list.github.toLowerCase() === github.toLowerCase()).flatMap(({ tests }) => tests).filter((test) => test.issue === issue || verifies?.includes(test.issue) === true);
  const waiting = own.filter((test) => test.waiting !== null);
  const first = WAITS.map((step) => waiting.find((test) => test.waiting?.for === step)?.waiting).find((wait) => wait !== undefined && wait !== null);
  if (first !== undefined && first !== null) return { kind: "waiting", wait: { ...first, next: waiting.some((test) => !isListed(test)) } };
  if (!own.some(isListed)) return null;
  const isCovered = verifies === null || group === "human_work" || verifies.every((n) => own.some((test) => test.issue === n));
  return isCovered ? { kind: "listed" } : null;
}

import type { RequirementsMeta, ScenarioDefinition } from "@nd-factory/contracts/onboarding";
import { githubRepo } from "@nd-factory/contracts/values";
import { OnboardingAnswerError } from "@nd-factory/core/onboarding-answers";
import type { CommandResult, CommandRunner } from "./command.ts";

// オンボーディングのリポジトリを、本人の gh のログインで private に作る（docs/nd-factory/onboarding.md の「リポジトリとプロジェクトを作る」）。
// 空いている名前の選び方と、二重に作らないことを、会話の AI の判断に任せない。作る前に名前を requirements.md に残し、途中で止まっても残りだけをやり直す

/** 「あとで作る」の選択肢 */
const LATER_LABEL = "あとで作る";
/** 「あとで作る」を残すコマンドの引数 */
export const LATER = "later";

const TIMEOUT_MS = 30_000;
/** 標準の質問の選択肢は 4 つまでで、1 つは「あとで作る」 */
const OWNERS_MAX = 3;
/** 番号を付けて空きを探す数の上限 */
const NUMBERS_MAX = 50;

type Repository = NonNullable<RequirementsMeta["repository"]>;

/** 今の状態。not_created は、本人の gh では作れなかった */
type RepositoryState =
  | { readonly state: "undecided" | "later"; readonly options: readonly string[] }
  | { readonly state: "pending" | "created"; readonly repository: string }
  | { readonly state: "not_created"; readonly repository: string; readonly reason: string };

/** gh を実行する。起動できないか、時間内に応答が無ければ投げる */
export async function runGh(gh: CommandRunner, args: readonly string[], input?: string): Promise<CommandResult> {
  try {
    return await gh(args, { timeoutMs: TIMEOUT_MS, ...(input === undefined ? {} : { input }) });
  } catch (error) {
    throw new OnboardingAnswerError(`gh を実行できない（${error instanceof Error ? error.message : String(error)}）`, { cause: error });
  }
}

export const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** GitHub にあるか。本人が見られないリポジトリは、無いものと見分けられない */
async function lookUp(gh: CommandRunner, repository: string): Promise<"none" | "private" | "public"> {
  const { code, stdout, stderr } = await runGh(gh, ["api", `repos/${repository}`, "--jq", ".private"]);
  if (code === 0) return stdout.trim() === "true" ? "private" : "public";
  if (stderr.includes("HTTP 404")) return "none";
  throw new OnboardingAnswerError(`GitHub で ${repository} があるかを確かめられない: ${firstLine(stderr)}`);
}

/** 同じ名前があれば -2・-3 … と番号を付けた、空いている名前を順に返す */
async function* freeNames(gh: CommandRunner, wanted: string): AsyncGenerator<string> {
  for (let n = 1; n <= NUMBERS_MAX; n += 1) {
    const name = n === 1 ? wanted : `${wanted}-${n}`;
    if ((await lookUp(gh, name)) === "none") yield name;
  }
}

async function freeName(gh: CommandRunner, wanted: string): Promise<string[]> {
  for await (const name of freeNames(gh, wanted)) return [name];
  return [];
}

/** 本人と、本人が入っている組織。組織を読めなければ本人だけ */
async function ownersOf(gh: CommandRunner): Promise<string[]> {
  const me = await runGh(gh, ["api", "user", "--jq", ".login"]);
  if (me.code !== 0) throw new OnboardingAnswerError(`GitHub のログインを確かめられない: ${firstLine(me.stderr)}`);
  const orgs = await runGh(gh, ["api", "user/memberships/orgs?state=active", "--jq", ".[].organization.login"]);
  return [me.stdout.trim(), ...(orgs.code === 0 ? orgs.stdout.split("\n").filter((line) => line !== "") : [])].slice(0, OWNERS_MAX);
}

/** 今の状態。まだ作っていなければ、持ち主ごとに空いている名前と「あとで作る」を出す */
export async function repositoryStatus(current: Repository | undefined, scenario: ScenarioDefinition, gh: CommandRunner): Promise<RepositoryState> {
  if (typeof current === "object") return { state: current.created ? "created" : "pending", repository: current.name };
  const names = await Promise.all((await ownersOf(gh)).map(async (owner) => await freeName(gh, `${owner}/${scenario.repository.name}`)));
  return { state: current ?? "undecided", options: [...names.flat(), LATER_LABEL] };
}

/**
 * private のリポジトリを 1 つだけ作る。できていれば何もしない。前に作りかけた名前が GitHub にあれば、作らずにそれを使う。
 * save は、GitHub へ頼む前と、できた後に呼ぶ
 */
export async function createRepository(current: Repository | undefined, wanted: string, gh: CommandRunner, save: (repository: Repository) => Promise<void>): Promise<RepositoryState> {
  if (!githubRepo.safeParse(wanted).success) throw new OnboardingAnswerError(`リポジトリは <持ち主>/<名前> の形で書く: ${wanted}`);
  const created = async (name: string): Promise<RepositoryState> => {
    await save({ name, created: true });
    return { state: "created", repository: name };
  };
  if (typeof current === "object") {
    if (current.created) return { state: "created", repository: current.name };
    const found = await lookUp(gh, current.name);
    if (found === "private") return await created(current.name);
    if (found === "public") throw new OnboardingAnswerError(`${current.name} が公開になっている。GitHub で private に直してもらってから、もう一度実行する`);
  }
  for await (const name of freeNames(gh, wanted)) {
    await save({ name, created: false });
    const { code, stderr } = await runGh(gh, ["repo", "create", name, "--private", "--add-readme"]);
    if (code === 0) return await created(name);
    // 本人から見えないリポジトリが、同じ名前を使っている
    if (/already exists/i.test(stderr)) continue;
    // 作れた後の手順（README など）だけが失敗していることもある
    return (await lookUp(gh, name)) === "private" ? await created(name) : { state: "not_created", repository: name, reason: firstLine(stderr) };
  }
  throw new OnboardingAnswerError(`${wanted} に番号を付けても、空いている名前が無い。別の名前を聞く`);
}

import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import type { ScenarioDefinition } from "@nd-factory/contracts/onboarding";
import { githubVisibility } from "@nd-factory/contracts/rows/local";
import { FIRST_REPOSITORY_NAME, githubRepo } from "@nd-factory/contracts/values";
import { contentsOf, type RepositoryContents } from "@nd-factory/core/development/next-step";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { DevelopmentError, firstLine, runGh } from "./development-github.ts";

// 開発に使うリポジトリを、本人の gh のログインで private に作る（docs/nd-factory/onboarding.md の「リポジトリとプロジェクトを作る」）。
// 空いている名前の選び方と、二重に作らないことを、会話の AI の判断に任せない。作る前に名前を移行の記録に残し、途中で止まっても残りだけをやり直す

/** 「あとで作る」の選択肢 */
const LATER_LABEL = "あとで作る";
/** 「あとで作る」を残すコマンドの引数 */
export const LATER = "later";

/** 標準の質問の選択肢は 4 つまでで、1 つは「あとで作る」 */
const OWNERS_MAX = 3;
/** 番号を付けて空きを探す数の上限 */
const NUMBERS_MAX = 50;

type RecordedRepository = NonNullable<DevelopmentRecord["repository"]>;

/** 今の状態。not_created は、本人の gh では作れなかった */
type RepositoryState =
  | { readonly state: "undecided" | "later"; readonly options: readonly string[] }
  | { readonly state: "pending" | "created"; readonly repository: string }
  | { readonly state: "not_created"; readonly repository: string; readonly reason: string };

/** GitHub のリポジトリの値を 1 つ読む。無ければ null。本人が見られないリポジトリは、無いものと見分けられない */
async function readRepository(gh: CommandRunner, path: string, jq: string): Promise<string | null> {
  const { code, stdout, stderr } = await runGh(gh, ["api", path, "--jq", jq]);
  if (code === 0) return stdout.trim();
  if (stderr.includes("HTTP 404")) return null;
  throw new DevelopmentError(`GitHub で ${path.replace(/^repos\//, "")} があるかを確かめられない: ${firstLine(stderr)}`);
}

const askToCreate = async (gh: CommandRunner, name: string) => await runGh(gh, ["repo", "create", name, "--private", "--add-readme"]);

/** 作ったのに、GitHub がまだ答えない */
const notReadable = (name: string): DevelopmentError => new DevelopmentError(`${name} を作ったが、GitHub からまだ読めない。少し待ってから、同じコマンドをもう一度実行する（二重には作らない）`);

/** 同じ名前があれば -2・-3 … と番号を付けた、空いている名前を順に返す */
async function* freeNames(gh: CommandRunner, wanted: string): AsyncGenerator<string> {
  for (let n = 1; n <= NUMBERS_MAX; n += 1) {
    const name = n === 1 ? wanted : `${wanted}-${n}`;
    if ((await findRepository(gh, `repos/${name}`)) === null) yield name;
  }
}

async function freeName(gh: CommandRunner, wanted: string): Promise<string[]> {
  for await (const name of freeNames(gh, wanted)) return [name];
  return [];
}

async function loginOf(gh: CommandRunner): Promise<string> {
  const me = await runGh(gh, ["api", "user", "--jq", ".login"]);
  if (me.code !== 0) throw new DevelopmentError(`GitHub のログインを確かめられない: ${firstLine(me.stderr)}`);
  return me.stdout.trim();
}

/** 本人と、本人が入っている組織。組織を読めなければ本人だけ */
async function ownersOf(gh: CommandRunner): Promise<string[]> {
  const me = await loginOf(gh);
  const orgs = await runGh(gh, ["api", "user/memberships/orgs?state=active", "--jq", ".[].organization.login"]);
  return [me, ...(orgs.code === 0 ? orgs.stdout.split("\n").filter((line) => line !== "") : [])].slice(0, OWNERS_MAX);
}

/** 今の状態。まだ作っていなければ、持ち主ごとに空いている名前と「あとで作る」を出す */
export async function repositoryStatus(current: RecordedRepository | undefined, isLater: boolean, scenario: ScenarioDefinition, gh: CommandRunner): Promise<RepositoryState> {
  if (current !== undefined) return { state: current.id === undefined ? "pending" : "created", repository: current.name };
  const names = await Promise.all((await ownersOf(gh)).map(async (owner) => await freeName(gh, `${owner}/${scenario.repository.name}`)));
  return { state: isLater ? LATER : "undecided", options: [...names.flat(), LATER_LABEL] };
}

/**
 * セットアップで本人が作ったリポジトリ（本人の my-first-app）を、そのまま使う。無いか、公開か、もうコードがあるか、ほかの作品が使っていれば null。
 * save は、使うと決めた後に 1 回呼ぶ
 */
export async function useFirstRepository(gh: CommandRunner, isUsed: (id: number) => Promise<boolean>, save: (repository: RecordedRepository) => Promise<void>): Promise<RepositoryState | null> {
  const found = await findRepository(gh, `repos/${await loginOf(gh)}/${FIRST_REPOSITORY_NAME}`);
  if (found === null || found.visibility === "public" || !found.can_push || (await isUsed(found.id))) return null;
  const contents = contentsIn(await readTree(gh, found.name));
  if (contents === "code") return null;
  if (contents === "no_commits") await addReadme(gh, found.name);
  await save({ name: found.name, id: found.id });
  return { state: "created", repository: found.name };
}

/**
 * private のリポジトリを 1 つだけ作る。できていれば作らない。前に作りかけた名前が GitHub にあれば、作らずにそれを使う。
 * save は、GitHub へ頼む前と、できた後に呼ぶ
 */
export async function createRepository(current: RecordedRepository | undefined, wanted: string, gh: CommandRunner, save: (repository: RecordedRepository) => Promise<void>): Promise<RepositoryState> {
  if (!githubRepo.safeParse(wanted).success) throw new DevelopmentError(`リポジトリは <持ち主>/<名前> の形で書く: ${wanted}`);
  const created = async ({ name, id }: Pick<FoundRepository, "name" | "id">): Promise<RepositoryState> => {
    if (current?.id !== id) await save({ name, id, made: true });
    // README を足す所だけが失敗していることもある
    if ((await readTree(gh, name)) === null) await addReadme(gh, name);
    return { state: "created", repository: name };
  };
  if (current?.id !== undefined) return await created({ name: current.name, id: current.id });
  if (current !== undefined) {
    const found = await findRepository(gh, `repos/${current.name}`);
    if (found?.visibility === "public") throw new DevelopmentError(`${current.name} が公開になっている。GitHub で private に直してもらってから、もう一度実行する`);
    if (found !== null) return await created(found);
  }
  for await (const name of freeNames(gh, wanted)) {
    await save({ name, made: true });
    const { code, stderr } = await askToCreate(gh, name);
    // 本人から見えないリポジトリが、同じ名前を使っている
    if (code !== 0 && /already exists/i.test(stderr)) continue;
    // 断られても、作れた後の手順（README など）だけが失敗していることがあるので探す
    const found = await findRepository(gh, `repos/${name}`);
    if (found !== null && found.visibility !== "public") return await created(found);
    if (code === 0) throw notReadable(name);
    return { state: "not_created", repository: name, reason: firstLine(stderr) };
  }
  throw new DevelopmentError(`${wanted} に番号を付けても、空いている名前が無い。別の名前を聞く`);
}

// ---- 会話から移る形。オンボーディングと違い、今あるリポジトリも使う（issues/3476/design.md の「移り始める合図と、移れる条件」） ----

/** undecided はまだ選んでいない。pending は、作るのを頼んだが、できたことをまだ確かめていない */
type SettledRepository =
  | { readonly state: "undecided" }
  | { readonly state: "pending"; readonly repository: string }
  | { readonly state: "ready"; readonly repository: string; readonly visibility: string; readonly contents: RepositoryContents }
  | { readonly state: "not_created"; readonly repository: string; readonly reason: string };

const foundRepository = z.object({ id: z.int().positive(), name: githubRepo, visibility: githubVisibility, can_push: z.boolean(), default_branch: z.string().min(1), created_at: z.iso.datetime() });
export type FoundRepository = z.infer<typeof foundRepository>;

export async function findRepository(gh: CommandRunner, path: string): Promise<FoundRepository | null> {
  const found = await readRepository(gh, path, "{id, name: .full_name, visibility, can_push: (.permissions.push // false), default_branch, created_at} | tojson");
  return found === null ? null : foundRepository.parse(JSON.parse(found));
}

const treeOf = z.object({ truncated: z.boolean(), files: z.array(z.object({ path: z.string(), sha: z.string() })) });
export type RepositoryTree = { readonly truncated: boolean; readonly files: ReadonlyMap<string, string> };

/** ref（コミットか tree の ID。既定は既定のブランチ）の全部のファイルの、パスと blob の ID。コミットが無ければ null */
export async function readTree(gh: CommandRunner, name: string, ref = "HEAD"): Promise<RepositoryTree | null> {
  const { code, stdout, stderr } = await runGh(gh, ["api", `repos/${name}/git/trees/${ref}?recursive=1`, "--jq", '{truncated, files: [.tree[] | select(.type != "tree") | {path, sha}]} | tojson']);
  if (code !== 0) {
    if (stderr.includes("HTTP 409")) return null;
    throw new DevelopmentError(`${name} の中身を確かめられない: ${firstLine(stderr)}`);
  }
  const { truncated, files } = treeOf.parse(JSON.parse(stdout));
  return { truncated, files: new Map(files.map(({ path, sha }) => [path, sha])) };
}

/** 既定のブランチの中身。own は、この移行が入れたファイル。一覧が途中で切れていたら、コードがあるものとして扱う */
export function contentsIn(tree: RepositoryTree | null, own?: ReadonlySet<string>): RepositoryContents {
  if (tree === null) return "no_commits";
  return tree.truncated ? "code" : contentsOf([...tree.files.keys()], own);
}

/** コミットの無いリポジトリに、名前だけの README を足す（.ndf/ の用意に、コミットが要る） */
async function addReadme(gh: CommandRunner, name: string): Promise<void> {
  const content = Buffer.from(`# ${name.split("/")[1] ?? name}\n`).toString("base64");
  const { code, stderr } = await runGh(gh, ["api", "-X", "PUT", `repos/${name}/contents/README.md`, "-f", "message=Add README.md", "-f", `content=${content}`]);
  if (code !== 0) throw new DevelopmentError(`${name} に README を足せない: ${firstLine(stderr)}`);
}

type Settling = {
  readonly gh: CommandRunner;
  /** ndf-home のリポジトリ。開発には使わせない */
  readonly home: string;
  /** ほかで使っているので開発には使えないリポジトリ（名前は小文字）と、その理由 */
  readonly taken: () => Promise<ReadonlyMap<string, string>>;
  /** 記録を ndf-home へ push する。GitHub に作成を頼む前と、数の ID が分かった後に呼ぶ */
  readonly save: (repository: RecordedRepository) => Promise<void>;
};

/** 前に頼んだ名前があればそれを、無ければ選んだ名前を探し、どちらも無ければ private で作る。作れなければ理由を返す */
async function findOrCreate(asked: string | undefined, wanted: string, { gh, save }: Settling): Promise<FoundRepository | { readonly refused: string }> {
  for (const name of new Set([asked ?? wanted, wanted])) {
    const found = await findRepository(gh, `repos/${name}`);
    if (found !== null) return found;
  }
  await save({ name: wanted });
  const { code, stderr } = await askToCreate(gh, wanted);
  // 作れた後の手順（README など）だけが失敗していることもあるので、断られても探す
  const made = await findRepository(gh, `repos/${wanted}`);
  if (made !== null) return made;
  if (code === 0) throw notReadable(wanted);
  return { refused: firstLine(stderr) };
}

/** 使うリポジトリを 1 つに決める。今あればそのまま使い、無ければ作る。wanted が無ければ、今の状態を読むだけ */
export async function settleRepository(current: RecordedRepository | undefined, wanted: string | undefined, settling: Settling): Promise<SettledRepository> {
  const { gh, home, taken, save } = settling;
  if (wanted !== undefined && !githubRepo.safeParse(wanted).success) throw new DevelopmentError(`リポジトリは <持ち主>/<名前> の形で書く: ${wanted}`);
  let found: FoundRepository;
  if (current?.id !== undefined) {
    if (wanted !== undefined && wanted.toLowerCase() !== current.name.toLowerCase()) throw new DevelopmentError(`使うリポジトリは、もう ${current.name} に決まっている。別のリポジトリで始めるなら、development start --new で新しい記録を作る`);
    const same = await findRepository(gh, `repositories/${current.id}`);
    if (same === null) throw new DevelopmentError(`${current.name} が GitHub で見つからない（消えたか、見る権限が無い）。作り直さずに止める。利用者に確かめてもらう`);
    found = same;
  } else {
    if (wanted === undefined) return current === undefined ? { state: "undecided" } : { state: "pending", repository: current.name };
    const reasons = await taken();
    const settled = await findOrCreate(current?.name, wanted, settling);
    if ("refused" in settled) return { state: "not_created", repository: wanted, reason: settled.refused };
    found = settled;
    if (found.name.toLowerCase() === home.toLowerCase()) throw new DevelopmentError(`${found.name} は ndf-home なので、開発には使えない。別の名前で作るか、別のリポジトリを選んでもらう`);
    const reason = reasons.get(found.name.toLowerCase());
    if (reason !== undefined) throw new DevelopmentError(`${found.name} は${reason}ので、開発には使えない。別の名前で作るか、別のリポジトリを選んでもらう`);
    if (!found.can_push) throw new DevelopmentError(`${found.name} に書き込む権限が無い。別の名前で作るか、別のリポジトリを選んでもらう`);
    await save({ name: found.name, id: found.id });
  }
  let contents = contentsIn(await readTree(gh, found.name));
  if (contents === "no_commits" && wanted !== undefined) {
    await addReadme(gh, found.name);
    contents = "readme_only";
  }
  return { state: "ready", repository: found.name, visibility: found.visibility, contents };
}

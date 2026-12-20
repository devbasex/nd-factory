import { isNdfHomeName, NDF_HOME_MARKER, type NdfHomeFound, ndfHomeMarkOf } from "@nd-factory/contracts/ndf-home";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { failed } from "../teams/rules.ts";
import { isSolo } from "../teams/teams.ts";
import { type GithubApp, GithubContentsError } from "./github-app.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { type AllowedRepository, allowedRepositories } from "./installations.ts";
import { ownedTeam } from "./rows.ts";

// ndf_homes.list。1 人だけのチームの導入で読める、ndf-home の名前のリポジトリの印と中身の有無（docs/nd-factory/mission-work.md の「専用のリポジトリ」）。
// 印のあるものは新しく作らずにつなぎ、印の無い中身のあるものには書き込まない。どちらにするかはフロントが ndfHomePlan で決める。
// 読むのは根のファイルの名前と印だけで、ほかのファイルの中身は読まない。ログにリポジトリの名前を出さない

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// 印と、既定のブランチの根のファイルの名前と、公開の範囲を 1 回で読む。コミットが無ければ home は null
const SELECTION = `visibility home: defaultBranchRef { target { ... on Commit { tree { entries { name } } marker: file(path: "${NDF_HOME_MARKER}") { object { ... on Blob { text } } } } } }`;

// GitHub の作成のページが足せるファイル（README・ライセンス・.gitignore）。これだけなら、空とみなしてそのまま使ってよいかを聞く
const STARTER = /^(readme(\.md)?|license(\.md|\.txt)?|\.gitignore)$/i;

type Node = Readonly<Record<string, unknown>> | null | undefined;
const at = (node: unknown, key: string): Node => (node !== null && typeof node === "object" ? ((node as Record<string, unknown>)[key] as Node) : null);

// 読めないリポジトリは、つながず書き込まない側（印の無い、中身のある、private と分からないもの）にする。名前は空いていない名前として数える
const unreadable = (github_repo: string): NdfHomeFound => ({ github_repo, mark: "none", empty: false, private: false });

async function inspect(github: GithubApp, repository: AllowedRepository): Promise<NdfHomeFound> {
  try {
    const found = await (await github.contents(repository.installationId, repository.name, "contents")).query(SELECTION);
    const commit = at(at(found, "home"), "target");
    const entries = at(at(commit, "tree"), "entries");
    const names = Array.isArray(entries) ? entries.map((entry: unknown) => String(at(entry, "name") ?? "")) : [];
    const text = at(at(at(commit, "marker"), "object"), "text");
    return {
      github_repo: repository.name,
      mark: ndfHomeMarkOf(typeof text === "string" ? text : null),
      empty: names.every((name) => STARTER.test(name)),
      private: repository.private && found["visibility"] === "PRIVATE",
    };
  } catch (error) {
    if (error instanceof GithubContentsError && error.cause === "access") return unreadable(repository.name);
    throw error;
  }
}

export const ndfHomesListHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const { team_id } = raw as { readonly team_id: Id<"team"> };
    const owned = await ownedTeam(ctx, team_id);
    if (!owned.ok) return owned.refused;
    if (!(await isSolo(ctx.db, team_id))) return refuse(409, "team_not_solo");
    const { github } = deps;
    if (github === null) return { result: { ok: true, items: [], next_cursor: null }, writes: [] };
    const candidates = [...(await allowedRepositories(deps, ctx, team_id, owned.person)).values()].filter((repository) => isNdfHomeName(repository.name));
    try {
      const items = await Promise.all(candidates.map((repository) => inspect(github, repository)));
      return { result: { ok: true, items, next_cursor: null }, writes: [] };
    } catch (error) {
      if (error instanceof GithubContentsError && error.cause === "rate") return refuse(503, "github_rate_limited");
      throw error;
    }
  };

import { isSelf } from "@nd-factory/core/auth";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { type GithubApp, type GithubContents, GithubContentsError } from "../projects/github-app.ts";
import { allowedRepositories } from "../projects/installations.ts";
import { personOf, repositoriesOf } from "../projects/rows.ts";
import { createSeatsOf } from "../teams/seats-of.ts";

// 読めるリポジトリの判定（docs/nd-factory/plugins.md の「読めるリポジトリ」）

export type RepositoryReader = Pick<GithubContents, "get">;

type Place = { readonly installationId: number; readonly name: string };
// 鍵は小文字の名前（GitHub は名前の大文字小文字を区別しない）
type Places = ReadonlyMap<string, Place>;

const once = <T>(read: () => Promise<T>): (() => Promise<T>) => {
  let found: Promise<T> | undefined;
  return () => (found ??= read());
};

async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof GithubContentsError && error.cause === "access") return null;
    throw error;
  }
}

/**
 * 呼び出した人が読めるリポジトリの読み手を返す関数を作る。読めなければ null で、無い・許していない・公開と確かめられないのどれかは分けない。
 * GitHub の呼び出しの上限に当たったら GithubContentsError を投げる。shown は、呼び出した人に見えるプロジェクト（委任なら、委任の範囲の中のもの）
 */
export function repositoryOpener(github: GithubApp, ctx: HandlerContext, shown: readonly string[]): (repository: string) => Promise<RepositoryReader | null> {
  const registered = once(async (): Promise<Places> => {
    const rows = (await Promise.all(shown.map((id) => repositoriesOf(ctx.db, id)))).flat();
    return new Map(rows.map(({ row }) => [row.github_repo.toLowerCase(), { installationId: row.installation_id, name: row.github_repo }]));
  });
  // 本人が結んだ導入で、結んだときに自分が許したもの。委任には、範囲の外のリポジトリの名前と中身が見えるので使わない
  const linked = once(async (): Promise<Places> => {
    if (!isSelf(ctx.principal)) return new Map();
    const person = personOf(ctx);
    const teams = await createSeatsOf(ctx.db)(person);
    return new Map((await Promise.all(teams.map(({ teamId }) => allowedRepositories({ github }, ctx, teamId, person)))).flatMap((places) => [...places]));
  });
  return async (repository) => {
    const name = repository.toLowerCase();
    for (const places of [registered, linked]) {
      const place = (await places()).get(name);
      const reader = place === undefined ? null : await orNull(() => github.contents(place.installationId, place.name, "contents"));
      if (reader !== null) return reader;
    }
    const carrier = [...(await registered()).values(), ...(await linked()).values()][0] ?? null;
    return orNull(() => github.publicContents(repository, carrier));
  };
}

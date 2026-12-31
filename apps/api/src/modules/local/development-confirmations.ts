import { type ConfirmedDestination, developmentConfirmationCodec, developmentConfirmationExpireAt, developmentConfirmationPrefix, type DevelopmentConfirmationRow } from "@nd-factory/contracts/development/confirmation";
import { githubVisibility } from "@nd-factory/contracts/rows/local/github-requests";
import { putIfAbsent, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { newId } from "@nd-factory/core/ids";
import { GithubContentsError } from "../projects/github-app.ts";
import { loadAll, loadProject, personOf, repositoriesOf } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import type { LocalDeps } from "./deps.ts";

// 渡してよい印（issues/3476/design.md の「渡してよい印」）を付ける・読む。文書の中身は受けず、持たない。
// 付けられるのが本人のログインだけなのは、操作の印（人だけ・ミッションの証明とつないだタブに閉じる）で認可が決める

type Reason = "repo_not_in_project" | "documents_unreadable" | "github_rate_limited";
const refuse = (reason: Reason): HandlerOutput => ({ result: failed(reason === "github_rate_limited" ? 503 : 409, reason), writes: [] });

type Read = { readonly visibility: ConfirmedDestination["visibility"] } | { readonly refused: Reason };

/** プロジェクトのリポジトリの、今の公開の範囲。名前を変えても読めるよう、数の ID で導入の一覧から今の名前を引く */
async function visibilityNow({ github }: LocalDeps, db: Db, { project_id, repository_id }: Pick<ConfirmedDestination, "project_id" | "repository_id">): Promise<Read> {
  // 数の ID を持たない前の行は、導入の一覧の名前で照らす
  const rows = (await repositoriesOf(db, project_id)).map(({ row }) => row).filter(({ github_id }) => github_id === undefined || github_id === repository_id);
  if (rows.length === 0) return { refused: "repo_not_in_project" };
  if (github == null) return { refused: "documents_unreadable" };
  try {
    for (const row of rows) {
      const installed = (await github.installation(row.installation_id))?.repositories.find((one) => one.repository_id === repository_id);
      if (installed === undefined || (row.github_id === undefined && row.github_repo !== installed.name)) continue;
      const found = await (await github.contents(row.installation_id, installed.name, "contents")).query("visibility");
      return { visibility: githubVisibility.parse(String(found["visibility"]).toLowerCase()) };
    }
  } catch (error) {
    if (!(error instanceof GithubContentsError)) throw error;
    return { refused: error.cause === "rate" ? "github_rate_limited" : "documents_unreadable" };
  }
  return { refused: rows.some(({ github_id }) => github_id === repository_id) ? "documents_unreadable" : "repo_not_in_project" };
}

type CreateItem = { readonly digest: string } & (
  | (Pick<ConfirmedDestination, "repository_id" | "project_id"> & { readonly seen: Pick<ConfirmedDestination, "visibility" | "team_id"> })
  | { readonly repository_id: null; readonly project_id: null }
);

const createHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as CreateItem;
    let destination: ConfirmedDestination | null = null;
    if (item.repository_id !== null) {
      const { repository_id, project_id, seen } = item;
      // 見られるプロジェクトかは認可が確かめている
      const team_id = (await loadProject(ctx.db, project_id))?.row.current_team_id;
      if (team_id == null) return { result: failed(404, "not_found"), writes: [] };
      const read = await visibilityNow(deps, ctx.db, { project_id, repository_id });
      if ("refused" in read) return refuse(read.refused);
      // 見た後に、公開の範囲かチームが変わった。本人が見ていない相手へ渡す印は付けない
      if (read.visibility !== seen.visibility || team_id !== seen.team_id) return { result: failed(409, "state_mismatch"), writes: [] };
      destination = { repository_id, visibility: read.visibility, project_id, team_id };
    }
    const confirmation_id = newId("dcf", ctx.clock);
    const created_at = ctx.clock.iso();
    const row = rowToCreate(developmentConfirmationCodec, { user_id: personOf(ctx), confirmation_id, digest: item.digest, destination, created_at, expire_at: developmentConfirmationExpireAt(created_at) });
    return { result: { ok: true, item: { confirmation_id } }, writes: [putIfAbsent({ table: "local", item: row, onConflict: "fail" })] };
  };

const listHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const { digest } = raw as { readonly digest: string };
    const userId = personOf(ctx);
    const rows = (await loadAll(ctx.db, developmentConfirmationCodec, `USER#${userId}`, developmentConfirmationPrefix(digest), "local"))
      .map(({ row }) => row)
      .filter(({ expire_at }) => expire_at * 1000 > ctx.clock.epochMs())
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const seated = new Set((await createSeatsOf(ctx.db)(userId)).map(({ teamId }) => String(teamId)));
    /** 渡す先が今も同じか。公開の範囲を読めなければ、変わったとは答えずに理由を返す */
    const validity = async ({ destination }: DevelopmentConfirmationRow): Promise<boolean | Reason> => {
      if (destination === null) return true;
      const team = (await loadProject(ctx.db, destination.project_id))?.row.current_team_id;
      if (team !== destination.team_id || !seated.has(destination.team_id)) return false;
      const read = await visibilityNow(deps, ctx.db, destination);
      if ("visibility" in read) return read.visibility === destination.visibility;
      return read.refused === "repo_not_in_project" ? false : read.refused;
    };
    const items = [];
    for (const row of rows) {
      const valid = await validity(row);
      if (typeof valid === "string") return refuse(valid);
      const { confirmation_id, destination, created_at, expire_at } = row;
      items.push({ confirmation_id, digest, destination, valid, created_at, expires_at: new Date(expire_at * 1000).toISOString() });
    }
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };

export const developmentConfirmationHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "development_confirmations.create": createHandler(deps),
  "development_confirmations.list": listHandler(deps),
});

import type { Principal } from "@nd-factory/core/auth";
import type { ProjectId } from "@nd-factory/core/authorize";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import type { GithubApp } from "./github-app.ts";
import { installationsLinkHandler, installationsListHandler, installationsStartHandler, installationsVerifyHandler } from "./installations.ts";
import { projectsCreateHandler, projectsGetHandler, projectsListHandler, projectsUpdateHandler } from "./projects.ts";
import { projectsCloseHandler, transfersAcceptHandler, transfersCreateHandler, transfersDeleteHandler, transfersListHandler } from "./transfers.ts";
import { repositoriesAddHandler, repositoriesListHandler, repositoriesRemoveHandler } from "./repositories.ts";

// プロジェクトのモジュール。F4（プロジェクト）・F5（GitHub App の導入・リポジトリ）・F6（割り当てを移す・閉じる）の操作のハンドラーを組む

// 移すプロジェクトの、止められるスプリントを止める（中身はスプリントのモジュールの stopTransferSprints。起点が渡す）。
// 移しの ID が今のものと違えば何もしない
export type StopSprints = (db: Db, at: { readonly project_id: string; readonly transfer_id: string }, now: string, log?: Logger) => Promise<void>;

export type ProjectModuleDeps = {
  readonly clock: Clock;
  // GitHub App を設定していない設置では null
  readonly github: GithubApp | null;
  readonly webOrigin: string;
  // 主体から見えるプロジェクト（認可と同じ読み手で求める）
  readonly visibleProjects: (principal: Principal) => Promise<readonly ProjectId[]>;
  readonly stopSprints: StopSprints;
  readonly log?: Logger;
};

export { settleTransfers } from "./transfers.ts";

export function createProjectHandlers(deps: ProjectModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "projects.list": projectsListHandler(deps),
    "projects.get": projectsGetHandler(deps),
    "projects.create": projectsCreateHandler(deps),
    "projects.update": projectsUpdateHandler(deps),
    "github_installations.list": installationsListHandler(deps),
    "github_installations.start": installationsStartHandler(deps),
    "github_installations.verify": installationsVerifyHandler(deps),
    "github_installations.link": installationsLinkHandler(deps),
    "repositories.list": repositoriesListHandler(deps),
    "repositories.add": repositoriesAddHandler(deps),
    "repositories.remove": repositoriesRemoveHandler(deps),
    "project_transfers.list": transfersListHandler(deps),
    "project_transfers.create": transfersCreateHandler(deps),
    "project_transfers.accept": transfersAcceptHandler(deps),
    "project_transfers.delete": transfersDeleteHandler(deps),
    "projects.close": projectsCloseHandler(deps),
  };
}

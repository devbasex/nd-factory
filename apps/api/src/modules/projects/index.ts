import type { Principal } from "@nd-factory/core/auth";
import type { ProjectId } from "@nd-factory/core/authorize";
import type { Clock } from "@nd-factory/core/clock";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { issueCandidatesListHandler } from "./candidates.ts";
import { createDocumentHandlers } from "./documents.ts";
import { executionSettingsGetHandler, executionSettingsUpdateHandler } from "./execution-settings.ts";
import type { GithubApp } from "./github-app.ts";
import { installationsLinkHandler, installationsListHandler, installationsStartHandler, installationsVerifyHandler } from "./installations.ts";
import { projectsCreateHandler, projectsGetHandler, projectsListHandler, projectsUpdateHandler } from "./projects.ts";
import { projectsArchiveHandler, transfersAcceptHandler, transfersCreateHandler, transfersDeleteHandler, transfersListHandler } from "./transfers.ts";
import { repositoriesAddHandler, repositoriesListHandler, repositoriesRemoveHandler, repositoriesUpdateHandler } from "./repositories.ts";

// プロジェクトのモジュール。F4（プロジェクト）・F5（GitHub App の導入・リポジトリ）・F6（割り当てを移す・プロジェクトを永久にアーカイブする）・F8（Issue の候補）・F38（文書ビューア）と、F17 の実行の場所の設定の操作のハンドラーを組む

export type ProjectModuleDeps = {
  readonly clock: Clock;
  // GitHub App を設定していない設置では null
  readonly github: GithubApp | null;
  readonly webOrigin: string;
  // 主体から見えるプロジェクト（認可と同じ読み手で求める）
  readonly visibleProjects: (principal: Principal) => Promise<readonly ProjectId[]>;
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
    "repositories.update": repositoriesUpdateHandler,
    "repositories.remove": repositoriesRemoveHandler(deps),
    "project_transfers.list": transfersListHandler(deps),
    "project_transfers.create": transfersCreateHandler(deps),
    "project_transfers.accept": transfersAcceptHandler(deps),
    "project_transfers.delete": transfersDeleteHandler(deps),
    "projects.archive": projectsArchiveHandler(deps),
    "issue_candidates.list": issueCandidatesListHandler(deps),
    ...createDocumentHandlers(deps),
    "execution_settings.get": executionSettingsGetHandler,
    "execution_settings.update": executionSettingsUpdateHandler,
  };
}

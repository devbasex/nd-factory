import type { Principal } from "@nd-factory/core/auth";
import type { ProjectId } from "@nd-factory/core/authorize";
import type { Clock } from "@nd-factory/core/clock";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import type { GithubApp } from "./github-app.ts";
import { installationsLinkHandler, installationsListHandler, installationsStartHandler, installationsVerifyHandler } from "./installations.ts";
import { projectsCreateHandler, projectsGetHandler, projectsListHandler, projectsUpdateHandler } from "./projects.ts";
import { repositoriesAddHandler, repositoriesListHandler, repositoriesRemoveHandler } from "./repositories.ts";

// プロジェクトのモジュール。F4（プロジェクト）と F5（GitHub App の導入・リポジトリ）の操作のハンドラーを組む

export type ProjectModuleDeps = {
  readonly clock: Clock;
  // GitHub App を設定していない設置では null
  readonly github: GithubApp | null;
  readonly webOrigin: string;
  // 主体から見えるプロジェクト（認可と同じ読み手で求める）
  readonly visibleProjects: (principal: Principal) => Promise<readonly ProjectId[]>;
  readonly log?: Logger;
};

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
  };
}

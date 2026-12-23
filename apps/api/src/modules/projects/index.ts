import type { Principal } from "@nd-factory/core/auth";
import type { ProjectId } from "@nd-factory/core/authorize";
import type { Clock } from "@nd-factory/core/clock";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { createByteCache } from "./byte-cache.ts";
import { issueCandidatesListHandler } from "./candidates.ts";
import { cloudFederationsUpdateHandler } from "./cloud-federation.ts";
import { createDocumentHandlers } from "./documents.ts";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import type { PrivateRepositoryCheck } from "../secrets/delivery.ts";
import type { GithubApp } from "./github-app.ts";
import { installationsLinkHandler, installationsListHandler, installationsStartHandler, installationsVerifyHandler } from "./installations.ts";
import { projectsCreateHandler, projectsGetHandler, projectsListHandler, projectsUpdateHandler } from "./projects.ts";
import { projectsArchiveHandler, transfersAcceptHandler, transfersCreateHandler, transfersDeleteHandler, transfersListHandler } from "./transfers.ts";
import { repositoriesAddHandler, repositoriesGetHandler, repositoriesListHandler, repositoriesRemoveHandler, repositoriesUpdateHandler } from "./repositories.ts";
import { withSharedDocuments } from "./shared-documents.ts";
import { sharedDocumentPlacesUpdateHandler } from "./shared-document-place.ts";
import { settingsBackupsCompleteImportHandler, settingsBackupsOverwriteHandler } from "./settings-backup-choose.ts";
import { settingsBackupsGetHandler } from "./settings-backup-get.ts";
import { createThemeHandlers } from "./themes.ts";
import { ndfHomesListHandler } from "./ndf-homes.ts";
import { workRepositoriesCreateHandler, workRepositoriesDeleteHandler, workRepositoriesUpdateHandler } from "./work-repository.ts";

// プロジェクトのモジュール。F4（プロジェクト）・F5（GitHub App の導入・リポジトリ）・F6（割り当てを移す・プロジェクトを永久にアーカイブする）・F8（Issue の候補）・F38（文書ビューアと共有文書）・F43（仕事のリポジトリとテーマ）・F44 のクラウドの連携の操作のハンドラーを組む

const CACHE_BYTES = 32 * 1024 * 1024;

export type ProjectModuleDeps = {
  readonly clock: Clock;
  // GitHub App を設定していない設置では null
  readonly github: GithubApp | null;
  readonly webOrigin: string;
  readonly flags: Pick<FeatureFlags, "isOn">;
  // 主体から見えるプロジェクト（認可と同じ読み手で求める）
  readonly visibleProjects: (principal: Principal) => Promise<readonly ProjectId[]>;
  // リポジトリが非公開と確かめられたときだけ真
  readonly isPrivateRepository: PrivateRepositoryCheck;
  // クラウドの 1 時間の証明の発行者の URL。設定のファイルに cloud_federation を書かない設置では無い
  readonly cloudIssuer?: string;
  readonly log?: Logger;
};

export { settleTransfers } from "./transfers.ts";

export function createProjectHandlers(deps: ProjectModuleDeps): Readonly<Record<string, Handler>> {
  // 文書とテーマが、同じ本文の控えを使う
  const cache = createByteCache(CACHE_BYTES);
  return {
    "projects.list": projectsListHandler(deps),
    "projects.get": projectsGetHandler(deps),
    "projects.create": projectsCreateHandler(deps),
    "projects.update": projectsUpdateHandler(deps),
    "shared_document_places.update": sharedDocumentPlacesUpdateHandler(deps),
    "cloud_federations.update": cloudFederationsUpdateHandler(deps),
    "github_installations.list": installationsListHandler(deps),
    "github_installations.start": installationsStartHandler(deps),
    "github_installations.verify": installationsVerifyHandler(deps),
    "github_installations.link": installationsLinkHandler(deps),
    "repositories.list": repositoriesListHandler(deps),
    "repositories.get": repositoriesGetHandler(deps),
    "repositories.add": repositoriesAddHandler(deps),
    "repositories.update": repositoriesUpdateHandler,
    "repositories.remove": repositoriesRemoveHandler(deps),
    "project_transfers.list": transfersListHandler(deps),
    "project_transfers.create": transfersCreateHandler(deps),
    "project_transfers.accept": transfersAcceptHandler(deps),
    "project_transfers.delete": transfersDeleteHandler(deps),
    "projects.archive": projectsArchiveHandler(deps),
    "issue_candidates.list": issueCandidatesListHandler(deps),
    ...withSharedDocuments(deps, cache, createDocumentHandlers(deps, cache)),
    "ndf_homes.list": ndfHomesListHandler(deps),
    "work_repositories.create": workRepositoriesCreateHandler(deps),
    "work_repositories.update": workRepositoriesUpdateHandler(deps),
    "work_repositories.delete": workRepositoriesDeleteHandler(deps),
    ...createThemeHandlers(deps, cache),
    "settings_backups.get": whenFlagOn(deps.flags, "settings_backup", settingsBackupsGetHandler(deps)),
    "settings_backups.complete_import": whenFlagOn(deps.flags, "settings_backup", settingsBackupsCompleteImportHandler(deps)),
    "settings_backups.overwrite": whenFlagOn(deps.flags, "settings_backup", settingsBackupsOverwriteHandler(deps)),
  };
}

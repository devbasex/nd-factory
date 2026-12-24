import { useEffect, useMemo } from "react";
import { generatePath, Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { type ReadSpec, useScreenRead, valueOf } from "./read.ts";
import type { SettingsAction } from "./settings-action.ts";

// 見えるプロジェクトの共有文書の置き場。プロジェクトのリポジトリを選ぶ欄（作成とサブの追加）が、選べない理由と、断られた理由を出すために使う

type Project = ListRow<"projects.list">;

export type DocumentPlaces = {
  loading: boolean;
  // そのリポジトリを置き場にしているプロジェクト。1 つのリポジトリを、複数のプロジェクトの置き場にできる
  projectsOf: (repository: string) => readonly Project[];
  // 置き場だからと断られたか
  refused: boolean;
};

export const isPlaceRefusal = ({ note }: SettingsAction): boolean => note?.key === reasonKey("repository_is_document_place");

// 読めなければ、置き場が無いものとして出す。登録できるかはサーバーが決める
export function useDocumentPlaces<R extends "R27" | "R28">(client: RouteClient<R>, io: ScreenIo, returnTo: string, action: SettingsAction): DocumentPlaces {
  const spec = useMemo(
    (): ReadSpec<R, Project[]> => ({
      // どちらのルートもこの操作を持つが、型の引数のままでは絞れない
      reads: [{ op: "projects.list" as Parameters<RouteClient<R>["call"]>[0], item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["projects.list"] ?? []) as Project[],
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const { reload } = read;
  const refused = isPlaceRefusal(action);
  // ページを開いた後に置き場になったので、どのプロジェクトのものかを読み直す
  useEffect(() => {
    if (refused) reload();
  }, [refused, reload]);
  const projects = valueOf(read) ?? [];
  return {
    loading: read.kind === "loading",
    projectsOf: (repository) => projects.filter((p) => p.shared_document_repository?.toLowerCase() === repository.toLowerCase()),
    refused,
  };
}

export const projectNames = (projects: readonly Project[]): string => projects.map((p) => p.name).join(" ・ ");

type PlacesOf = { repositories: readonly string[]; places: DocumentPlaces };

// 置き場の設定を変える場所（プロジェクトの設定）へのリンク
function PlaceLinks({ repositories, places }: PlacesOf) {
  const { t } = useI18n();
  const projects = new Map(repositories.flatMap(places.projectsOf).map((p) => [p.project_id, p]));
  return [...projects.values()].map((p) => (
    <Link key={p.project_id} className="nd-link-block" to={`${generatePath(routePath("R9"), { teamId: p.team_id })}?${new URLSearchParams({ item: "projects", project: p.project_id })}`}>
      {t("screens.documentPlaces.open", { project: p.name })}
    </Link>
  ));
}

/** 選べるものが無いときに、どのリポジトリがどのプロジェクトの置き場かを並べる */
export function PlaceList({ repositories, places }: PlacesOf) {
  const { t } = useI18n();
  return (
    <>
      <ul className="nd-queue">
        {repositories.map((repository) => (
          <li key={repository} className="nd-queue-row" data-place={repository}>
            <span>{repository}</span>
            <span className="nd-note">{t("screens.documentPlaces.of", { project: projectNames(places.projectsOf(repository)) })}</span>
          </li>
        ))}
      </ul>
      <PlaceLinks repositories={repositories} places={places} />
    </>
  );
}

/** 置き場だからと断られた理由。repositories は送ったもの。どれが置き場かをまだ読めていなければ、送ったものをすべて挙げる */
export function PlaceRefusal({ repositories, places }: PlacesOf) {
  const { t } = useI18n();
  if (!places.refused) return null;
  const placed = repositories.filter((repository) => places.projectsOf(repository).length > 0);
  return (
    <div className="nd-error" role="alert" data-part="note">
      {placed.length === 0 ? <p>{t("screens.documentPlaces.refusedUnknown", { repositories: repositories.join(", ") })}</p> : null}
      {placed.map((repository) => (
        <p key={repository}>{t("screens.documentPlaces.refused", { repository, project: projectNames(places.projectsOf(repository)) })}</p>
      ))}
      <PlaceLinks repositories={placed} places={places} />
    </div>
  );
}

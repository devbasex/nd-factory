import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import type { I18n } from "../i18n/context.ts";
import type { ScreenReadView } from "./shared/read.ts";
import type { SettingsAction } from "./shared/settings-action.ts";

// プロジェクトの設定（R28）の項目が共有する形（docs/nd-factory/project-settings.md の「項目の行」）

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "projects.get" }>;
export type Project = Extract<ResultOf<GetOp>, { ok: true }>["item"];
export type Repository = ListRow<"repositories.list">;
export type ProjectDetail = { project: Project | null; repositories: Repository[] };

/** 項目の中身が受けるもの。read は、保存の後の読み直しと、ほかで先に変わったことを見るのに使う */
export type ProjectItemProps = {
  project: Project;
  owner: boolean;
  action: SettingsAction;
  client: RouteClient<"R28">;
  io: ScreenIo;
  returnTo: string;
  read: ScreenReadView<ProjectDetail>;
};

/** メインのリポジトリの名前とサブの数。プロジェクトの一覧と、項目「リポジトリ」の行に出す */
export const repositoriesLine = (t: I18n["t"], primary: string, subs: number): string => [primary, ...(subs === 0 ? [] : [t("screens.projects.subs", { count: subs })])].join(" ・ ");

/** 結果の「元に戻す」の後にフォーカスを返す所。押したボタン・候補・削除した行は保存すると消えるので、消えない項目の行のボタンにする */
export const quickOf = (at: Element | null): { origin?: HTMLElement } => {
  const origin = at?.closest("[data-item]")?.querySelector<HTMLElement>('[data-part="quick"] button');
  return origin == null ? {} : { origin };
};

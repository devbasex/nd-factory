import type { Clock } from "@nd-factory/core/clock";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { teamChildModesUpdateHandler } from "./child-mode.ts";
import { childrenCreateHandler, childrenDeleteHandler, childrenListHandler, childrenRestoreHandler, childrenUpdateHandler } from "./children.ts";
import { type ProjectsOfTeam, teamsDeleteHandler } from "./delete.ts";
import { invitationsAcceptHandler, invitationsCreateHandler, invitationsDeleteHandler, invitationsListHandler } from "./invitations.ts";
import { seatsDeleteHandler, seatsLeaveHandler, seatsListHandler, seatsUpdateHandler } from "./seats.ts";
import { teamsCreateHandler, teamsGetHandler, teamsListHandler, teamsUpdateHandler } from "./teams.ts";

// チームのモジュール。チームと席と招待とチャイルドモードと子どもの利用者の 19 操作のハンドラーを組む

// log は結果の種類だけを info で出す（メールアドレスと利用者の ID の一覧は出さない）。api-fn.ts の配線が渡す
// projectsOf はチームを消す（teams.delete）ときに割り当てたプロジェクトを数える、プロジェクトのモジュールの関数。api-fn の配線が渡す
// flags は、チャイルドモードと子どもの利用者の操作をトグル guide.kids_mode で絞る。渡さなければ Off
export type TeamModuleDeps = { readonly clock: Clock; readonly flags?: Pick<FeatureFlags, "isOn">; readonly log?: Logger; readonly projectsOf?: ProjectsOfTeam };

export const TEAM_OPERATION_NAMES = [
  "teams.list",
  "teams.get",
  "teams.create",
  "teams.update",
  "team_child_modes.update",
  "children.list",
  "children.create",
  "children.update",
  "children.delete",
  "children.restore",
  "seats.list",
  "seats.update",
  "seats.delete",
  "seats.leave",
  "teams.delete",
  "invitations.list",
  "invitations.create",
  "invitations.accept",
  "invitations.delete",
] as const;

export type TeamOperationName = (typeof TEAM_OPERATION_NAMES)[number];

export function createTeamHandlers(deps: TeamModuleDeps): Readonly<Record<TeamOperationName, Handler>> {
  const kidsOnly = (handler: Handler) => whenFlagOn(deps.flags ?? { isOn: async () => false }, "guide.kids_mode", handler);
  return {
    "teams.list": teamsListHandler(deps),
    "teams.get": teamsGetHandler(deps),
    "teams.create": teamsCreateHandler(deps),
    "teams.update": teamsUpdateHandler(deps),
    "team_child_modes.update": kidsOnly(teamChildModesUpdateHandler(deps)),
    "children.list": kidsOnly(childrenListHandler(deps)),
    "children.create": kidsOnly(childrenCreateHandler(deps)),
    "children.update": kidsOnly(childrenUpdateHandler(deps)),
    "children.delete": kidsOnly(childrenDeleteHandler(deps)),
    "children.restore": kidsOnly(childrenRestoreHandler(deps)),
    "seats.list": seatsListHandler(deps),
    "seats.update": seatsUpdateHandler(deps),
    "seats.delete": seatsDeleteHandler(deps),
    "seats.leave": seatsLeaveHandler(deps),
    "teams.delete": teamsDeleteHandler(deps),
    "invitations.list": invitationsListHandler(deps),
    "invitations.create": invitationsCreateHandler(deps),
    "invitations.accept": invitationsAcceptHandler(deps),
    "invitations.delete": invitationsDeleteHandler(deps),
  };
}

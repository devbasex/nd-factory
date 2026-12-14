import type { MessageKey } from "../i18n/translate.ts";
import { ROUTE_OPERATIONS } from "./route-operations.generated.ts";

// 画面マップの表。ルーター・ナビゲーション・e2e・操作の対応の検査がこの表を読む

export type RouteId = keyof typeof ROUTE_OPERATIONS;
type RouteGroup = "signin" | "main" | "project" | "team" | "me";

export type RouteDef<R extends RouteId = RouteId> = {
  readonly id: R;
  readonly path: string;
  readonly group: RouteGroup;
  readonly titleKey: MessageKey;
  readonly operations: readonly string[];
  // つながっていないときに、最後に受け取った中身を読めるか
  readonly offline: boolean;
};

type Row = [RouteId, string, RouteGroup, string, boolean];

const ROWS: Row[] = [
  ["R1", "/signin", "signin", "signin", false],
  ["R2", "/", "main", "home", true],
  ["R3", "/p/:projectId", "project", "sprints", true],
  ["R4", "/p/:projectId/start", "project", "sprintStart", false],
  ["R5", "/p/:projectId/sprints/:sprintId", "project", "sprintDetail", true],
  ["R6", "/p/:projectId/approvals/:approvalId", "project", "approvalDetail", true],
  ["R8", "/p/:projectId/settings", "project", "projectSettings", false],
  ["R9", "/t/:teamId", "team", "team", false],
  ["R10", "/t/:teamId/projects/new", "team", "projectNew", false],
  ["R11", "/t/:teamId/execution", "team", "execution", false],
  ["R12", "/t/:teamId/usage", "team", "usage", false],
  ["R13", "/t/:teamId/audit", "team", "audit", false],
  ["R14", "/me", "me", "me", true],
  ["R16", "/approvals", "main", "approvals", true],
  ["R17", "/m/:machineId/c/:containerId/sessions/:sessionId", "main", "localSession", true],
];

export const ROUTES: readonly RouteDef[] = ROWS.map(([id, path, group, name, offline]) => ({
  id,
  path,
  group,
  titleKey: `routes.${name}.title` as MessageKey,
  operations: ROUTE_OPERATIONS[id],
  offline,
}));

// ルート ID からパスを引く。パスを別の場所に書かず、この表だけを正にする
export function routePath(id: RouteId): string {
  const route = ROUTES.find((r) => r.id === id);
  if (route === undefined) throw new Error(`unknown route: ${id}`);
  return route.path;
}

/** 画面の題の文言のキー */
export const titleKeyOf = (id: RouteId): MessageKey => ROUTES.find((r) => r.id === id)!.titleKey;

/** 持ち主のチームの、管理の画面。設定の画面を 1 つにまとめるまで（#621）の並び */
export const TEAM_ROUTES = ["R9", "R11", "R12", "R13"] as const satisfies readonly RouteId[];

const PATTERNS = ROUTES.map((r) => new RegExp(`^${r.path.replace(/:\w+/g, "[^/]+")}/?$`));

export function isMapPath(pathname: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(pathname));
}

export type ReturnKind = "return:signin" | "return:link" | "return:github" | "return:signout";

// ルーターより先に戻り先を判定する。順は、サインアウト → ログインをつなぐ → GitHub App を結ぶ → サインイン
export function matchReturn(url: URL): ReturnKind | null {
  if (url.pathname === "/signed-out") return "return:signout";
  if (url.pathname === "/me/logins/return") return "return:link";
  if (url.pathname === "/github/return") return "return:github";
  if (url.pathname === "/" && url.searchParams.has("code") && url.searchParams.has("state")) return "return:signin";
  return null;
}

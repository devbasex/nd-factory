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
  ["R9", "/t/:teamId", "team", "team", false],
  ["R14", "/me", "me", "me", true],
  ["R16", "/approvals", "main", "approvals", true],
  ["R17", "/m/:machineId/c/:containerId/sessions/:sessionId", "main", "localSession", true],
  ["R18", "/setup", "main", "setup", false],
  ["R19", "/me/machines", "me", "machines", true],
  ["R20", "/me/machines/new", "me", "machineNew", false],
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

const PATTERNS = ROUTES.map((r) => new RegExp(`^${r.path.replace(/:\w+/g, "[^/]+")}/?$`));

// 設定を 3 つの区分にまとめてやめたルート（R8・R10〜R13。#621）の古い URL と、移す先の R9 の項目（?item=）。
// ブックマークと、届いた通知から開けるようにする。番号は使い回さない
const MOVED: readonly { pattern: RegExp; item: string | null; extra?: Readonly<Record<string, string>> }[] = [
  { pattern: /^\/t\/([^/]+)\/projects\/new\/?$/, item: "projects", extra: { new: "1" } },
  // 実行の場所は、選べる場所が自分のマシンだけの間は項目を出さない（web-routes.md の「やめるルート」）
  { pattern: /^\/t\/([^/]+)\/execution\/?$/, item: null },
  { pattern: /^\/t\/([^/]+)\/usage\/?$/, item: "usage" },
  { pattern: /^\/t\/([^/]+)\/audit\/?$/, item: "audit" },
];
const MOVED_PROJECT = /^\/p\/([^/]+)\/settings\/?$/;

// 設定の「自分のマシン」で、そのマシンの項目（動作環境か NDF の認証）を開く path
export function machineSettingsPath(machineId: string | undefined, item: "environment" | "auth" = "environment"): string {
  if (machineId === undefined) return routePath("R19");
  return `${routePath("R19")}?${new URLSearchParams({ machine: machineId, item }).toString()}`;
}

export function isMapPath(pathname: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(pathname)) || MOVED.some((m) => m.pattern.test(pathname)) || MOVED_PROJECT.test(pathname);
}

const teamSettingsPath = (teamId: string, params: Readonly<Record<string, string>>, search: string): string => {
  const query = new URLSearchParams(search);
  for (const [key, value] of Object.entries(params)) query.set(key, value);
  const text = query.toString();
  return `${routePath("R9").replace(":teamId", encodeURIComponent(teamId))}${text === "" ? "" : `?${text}`}`;
};

/**
 * やめたルートの古い URL の移す先。古い URL でなければ null。プロジェクトの設定（R8）はプロジェクトのチームを引くので、
 * 枠の projects.list を読む前は "waiting"、見えないプロジェクトは "/" を返す。検索の値（?notice= など）は残す
 */
export function movedPath(pathname: string, search: string, projectTeams: ReadonlyMap<string, string> | null): string | "waiting" | null {
  for (const { pattern, item, extra } of MOVED) {
    const teamId = pattern.exec(pathname)?.[1];
    if (teamId !== undefined) return teamSettingsPath(decodeURIComponent(teamId), { ...(item === null ? {} : { item }), ...extra }, search);
  }
  const projectId = MOVED_PROJECT.exec(pathname)?.[1];
  if (projectId === undefined) return null;
  if (projectTeams === null) return "waiting";
  const id = decodeURIComponent(projectId);
  const teamId = projectTeams.get(id);
  return teamId === undefined ? "/" : teamSettingsPath(teamId, { item: "projects", project: id }, search);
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

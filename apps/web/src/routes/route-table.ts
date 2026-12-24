import type { MessageKey } from "../i18n/translate.ts";
import { ROUTE_OPERATIONS } from "./route-operations.generated.ts";

// ルートマップの表。ルーター・ナビゲーション・e2e・操作の対応の検査がこの表を読む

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
  ["R6", "/p/:projectId/approvals/:approvalId", "project", "approvalDetail", true],
  ["R9", "/t/:teamId", "team", "team", false],
  ["R14", "/me", "me", "me", true],
  ["R16", "/approvals", "main", "approvals", true],
  ["R17", "/m/:machineId/c/:containerId/sessions/:sessionId", "main", "localSession", true],
  ["R18", "/setup", "main", "setup", false],
  ["R19", "/me/machines", "me", "machines", true],
  ["R20", "/me/machines/new", "me", "machineNew", false],
  ["R22", "/p/:projectId/docs", "project", "documents", false],
  ["R23", "/me/ndf-settings", "me", "ndfSettings", true],
  ["R24", "/p/:projectId/themes/:themeId", "project", "theme", true],
  ["R25", "/sessions", "main", "pastSessions", true],
  ["R26", "/admin", "me", "admin", false],
  ["R27", "/projects", "me", "projects", false],
  ["R28", "/p/:projectId/settings", "project", "projectSettings", false],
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

/** ページの題の文言のキー */
export const titleKeyOf = (id: RouteId): MessageKey => ROUTES.find((r) => r.id === id)!.titleKey;

const PATTERNS = ROUTES.map((r) => new RegExp(`^${r.path.replace(/:\w+/g, "[^/]+")}/?$`));

// 設定を 3 つの区分にまとめてやめたチームのルート（R10〜R13。#621）の古い URL と、移す先の R9 の項目（?item=）。
// ブックマークと、届いた通知から開けるようにする。番号は使い回さない
const MOVED: readonly { pattern: RegExp; item: string | null; extra?: Readonly<Record<string, string>> }[] = [
  { pattern: /^\/t\/([^/]+)\/projects\/new\/?$/, item: "projects", extra: { new: "1" } },
  // 実行の場所は、選べる場所が自分のマシンだけの間は項目を出さない（web-routes.md の「やめるルート」）
  { pattern: /^\/t\/([^/]+)\/execution\/?$/, item: null },
  { pattern: /^\/t\/([^/]+)\/usage\/?$/, item: "usage" },
  { pattern: /^\/t\/([^/]+)\/audit\/?$/, item: "audit" },
];
// プロジェクトのページ（R3・R4・R5。#632）。どれもセッションの一覧へ移す
const MOVED_TO_SESSIONS = /^\/p\/([^/]+)(?:\/start|\/sprints\/[^/]+)?\/?$/;

// 設定の「自分のマシン」で、そのマシンの項目（動作環境か NDF の認証）を開く path
export function machineSettingsPath(machineId: string | undefined, item: "environment" | "auth" = "environment"): string {
  if (machineId === undefined) return routePath("R19");
  return `${routePath("R19")}?${new URLSearchParams({ machine: machineId, item }).toString()}`;
}

/** 設定の「アカウント」の「NDF の認証」を開く path。PC を指すと、その PC の続けて許可を開く。start なら、開いてすぐ 1 件目を始める（「次へ」から開くとき） */
export function authSetupPath(machineId?: string, start = false): string {
  return `${routePath("R14")}?${new URLSearchParams({ item: "auth", ...(machineId === undefined ? {} : { machine: machineId }), ...(machineId !== undefined && start ? { start: "1" } : {}) }).toString()}`;
}

/**
 * プロジェクトの文書を開く path。リポジトリと文書のパスを省くと、主のリポジトリの最初の文書を開く。
 * ref は文書の版（branch:<名前>・tag:<名前>・pr:<番号>・commit:<SHA>）で、省くと設定で決めたブランチの先頭。
 * doc は共有文書の ID で、渡すときは repo と path を渡さない。repo に SHARED_DOCUMENTS を渡すと、共有文書の一覧を開く
 */
export function documentsPath(projectId: string, query: { readonly repo?: string; readonly doc?: string; readonly ref?: string; readonly path?: string; readonly view?: "source" }, hash = ""): string {
  const search = new URLSearchParams(query).toString();
  return `${routePath("R22").replace(":projectId", encodeURIComponent(projectId))}${search === "" ? "" : `?${search}`}${hash === "" ? "" : `#${encodeURIComponent(hash)}`}`;
}

/** プロジェクトの設定（R28）を開く path。チームを入れないので、移管しても切れない */
export const projectSettingsPath = (projectId: string): string => routePath("R28").replace(":projectId", encodeURIComponent(projectId));

/** プロジェクトの一覧（R27）を開く path。チームを渡すとそのチームを先頭に出し、create なら作成の欄を開く */
export function projectsPath(teamId?: string, create = false): string {
  const search = new URLSearchParams({ ...(teamId === undefined ? {} : { team: teamId }), ...(create ? { new: "1" } : {}) }).toString();
  return `${routePath("R27")}${search === "" ? "" : `?${search}`}`;
}

/** プロジェクトの作成と設定の欄が、一覧・作成の欄・設定へ移る path。settings と create は、開いた欄の戻り先にも使う */
export type ProjectPaths = {
  readonly list: string;
  readonly create: (teamId: string) => string;
  readonly settings: (projectId: string) => string;
};

/** R27・R28 で開くときの path。teamId は一覧の先頭に出すチーム */
export const projectPaths = (teamId?: string): ProjectPaths => ({ list: projectsPath(teamId), create: (id) => projectsPath(id, true), settings: projectSettingsPath });

/** 設定の「チーム」の「プロジェクト」の項目の中で開くときの path */
export const teamProjectPaths = (teamId: string): ProjectPaths => ({
  list: teamSettingsPath(teamId, { item: "projects" }, ""),
  create: (id) => teamSettingsPath(id, { item: "projects", new: "1" }, ""),
  settings: (projectId) => teamSettingsPath(teamId, { item: "projects", project: projectId }, ""),
});

/** 設定の「ndf-home」を開く path */
export const myWorkPath = `${routePath("R14")}?item=work`;

/** ndf-home のリポジトリのテーマを開く path */
export const themePath = (projectId: string, themeId: string): string => routePath("R24").replace(":projectId", encodeURIComponent(projectId)).replace(":themeId", encodeURIComponent(themeId));

export function isMapPath(pathname: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(pathname)) || MOVED.some((m) => m.pattern.test(pathname)) || MOVED_TO_SESSIONS.test(pathname);
}

const teamSettingsPath = (teamId: string, params: Readonly<Record<string, string>>, search: string): string => {
  const query = new URLSearchParams(search);
  for (const [key, value] of Object.entries(params)) query.set(key, value);
  const text = query.toString();
  return `${routePath("R9").replace(":teamId", encodeURIComponent(teamId))}${text === "" ? "" : `?${text}`}`;
};

/** やめたルートの移す先。teamId はヘッダーで選ぶチームで、変えないなら無い */
export type Moved = { to: string; teamId?: string };

/**
 * やめたルートの古い URL の移す先。古い URL でなければ null。プロジェクトの URL はプロジェクトのチームを引くので、
 * プロジェクトを読む前は "waiting" を返す。検索の値（?notice= など）は残す
 */
export function movedPath(pathname: string, search: string, projectTeams: ReadonlyMap<string, string> | null): Moved | "waiting" | null {
  for (const { pattern, item, extra } of MOVED) {
    const teamId = pattern.exec(pathname)?.[1];
    if (teamId !== undefined) return { to: teamSettingsPath(decodeURIComponent(teamId), { ...(item === null ? {} : { item }), ...extra }, search) };
  }
  const projectId = MOVED_TO_SESSIONS.exec(pathname)?.[1];
  if (projectId === undefined) return null;
  if (projectTeams === null) return "waiting";
  const teamId = projectTeams.get(decodeURIComponent(projectId));
  return { to: `/${search}`, ...(teamId === undefined ? {} : { teamId }) };
}

export type ReturnKind = "return:signin" | "return:link" | "return:github" | "return:signout";

// ルーターより先に戻り先を判定する。順は、サインアウト → ログインをつなぐ → GitHub App を結ぶ → サインイン。
// サインインの戻りは、認可コードの付いた戻りと、IdP か Cognito が断った error 付きの戻り（#1157）の両方
export function matchReturn(url: URL): ReturnKind | null {
  if (url.pathname === "/signed-out") return "return:signout";
  if (url.pathname === "/me/logins/return") return "return:link";
  if (url.pathname === "/github/return") return "return:github";
  const answered = url.searchParams.has("code") || url.searchParams.has("error");
  if (url.pathname === "/" && answered && url.searchParams.has("state")) return "return:signin";
  return null;
}

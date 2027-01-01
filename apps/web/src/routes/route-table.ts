import { CONNECTOR_RETURN_PATH } from "@nd-factory/contracts/connectors";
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
  ["R29", "/m/:machineId/c/:containerId/browser", "main", "browserPage", false],
  ["R30", "/help/:documentId?", "main", "help", true],
  ["R31", "/connect/google-workspace", "me", "connectGoogle", false],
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

const PATTERNS = ROUTES.map((r) => new RegExp(`^${r.path.replace(/\/:\w+\?/g, "(?:/[^/]+)?").replace(/:\w+/g, "[^/]+")}/?$`));

// 設定にまとめてやめたチームのルート（R11〜R13。#621）の古い URL と、移す先の R9 の項目（?item=）。
// ブックマークと、届いた通知から開けるようにする。番号は使い回さない
const MOVED: readonly { pattern: RegExp; item: string | null }[] = [
  // 実行の場所は、選べる場所が自分のマシンだけの間は項目を出さない（web-routes.md の「やめるルート」）
  { pattern: /^\/t\/([^/]+)\/execution\/?$/, item: null },
  { pattern: /^\/t\/([^/]+)\/usage\/?$/, item: "usage" },
  { pattern: /^\/t\/([^/]+)\/audit\/?$/, item: "audit" },
];
// 設定の「チーム」（R9）と、やめたプロジェクトの作成のルート（R10）。「チーム」の中にあったプロジェクトの URL を引く
const TEAM_PROJECTS = /^\/t\/([^/]+)(\/projects\/new)?\/?$/;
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

/** PC の Chrome の接続専用のページ（R29）を開く path。載せるのはマシンとセッションの ID だけで、チケットなどの秘密は載せない */
export const browserPagePath = (machineId: string, containerId: string): string => routePath("R29").replace(":machineId", encodeURIComponent(machineId)).replace(":containerId", encodeURIComponent(containerId));

/** ヘルプ（R30）を開く path。文書の id を渡さなければ目次を開く */
export const helpPath = (documentId?: string, hash = ""): string => `/help${documentId === undefined ? "" : `/${encodeURIComponent(documentId)}`}${hash === "" ? "" : `#${encodeURIComponent(hash)}`}`;

/** チームのアプリで Google につなぐページ（R31）を開く path。開くと、そのまま Google の許可のページへ移る */
export const connectGooglePath = (teamId: string): string => `${routePath("R31")}?${new URLSearchParams({ team: teamId }).toString()}`;

/** 設定の「チーム」の「コネクタ」を開く path */
export const teamConnectorsPath = (teamId: string): string => teamSettingsPath(teamId, "connectors", "");

/** 設定の「プラグイン」を開く path */
export const pluginsPath = `${routePath("R14")}?item=plugins`;
/** プラグインを検索して追加するページ */
export const pluginAddPath = `${pluginsPath}&add=1`;

/** 設定の「ndf-home」を開く path */
export const myWorkPath = `${routePath("R14")}?item=work`;

/** ndf-home のリポジトリのテーマを開く path */
export const themePath = (projectId: string, themeId: string): string => routePath("R24").replace(":projectId", encodeURIComponent(projectId)).replace(":themeId", encodeURIComponent(themeId));

export function isMapPath(pathname: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(pathname)) || TEAM_PROJECTS.test(pathname) || MOVED.some((m) => m.pattern.test(pathname)) || MOVED_TO_SESSIONS.test(pathname);
}

const teamSettingsPath = (teamId: string, item: string | null, search: string): string => {
  const query = new URLSearchParams(search);
  if (item !== null) query.set("item", item);
  const text = query.toString();
  return `${routePath("R9").replace(":teamId", encodeURIComponent(teamId))}${text === "" ? "" : `?${text}`}`;
};

/**
 * 「チーム」の中にあったプロジェクトの一覧・設定・作成の欄の、前の URL の移す先（docs/nd-factory/project-settings.md の「前の URL とリンク」）。
 * 前の URL でなければ null。URL の ID だけで決め、プロジェクトの一覧を読むのを待たない。ほかの検索の値（?notice= など）は残す
 */
export function movedProjectsPath(pathname: string, search: string): string | null {
  const found = TEAM_PROJECTS.exec(pathname);
  if (found === null) return null;
  const [, teamId, closed] = found;
  const kept = new URLSearchParams(search);
  // 招待のリンクは、ほかの値があっても「チーム」が受ける
  if (closed === undefined && (kept.get("item") !== "projects" || kept.has("invitation"))) return null;
  const project = closed === undefined ? kept.get("project") : null;
  const create = closed !== undefined || kept.get("new") === "1";
  for (const name of ["item", "project", "new"]) kept.delete(name);
  const to = project === null ? projectsPath(decodeURIComponent(teamId!), create) : projectSettingsPath(project);
  return kept.size === 0 ? to : `${to}${to.includes("?") ? "&" : "?"}${kept}`;
}

/** やめたルートの移す先。teamId はヘッダーで選ぶチームで、変えないなら無い */
export type Moved = { to: string; teamId?: string };

/**
 * やめたルートの古い URL の移す先。古い URL でなければ null。プロジェクトの URL はプロジェクトのチームを引くので、
 * プロジェクトを読む前は "waiting" を返す。検索の値（?notice= など）は残す
 */
export function movedPath(pathname: string, search: string, projectTeams: ReadonlyMap<string, string> | null): Moved | "waiting" | null {
  const projects = movedProjectsPath(pathname, search);
  if (projects !== null) return { to: projects };
  for (const { pattern, item } of MOVED) {
    const teamId = pattern.exec(pathname)?.[1];
    if (teamId !== undefined) return { to: teamSettingsPath(decodeURIComponent(teamId), item, search) };
  }
  const projectId = MOVED_TO_SESSIONS.exec(pathname)?.[1];
  if (projectId === undefined) return null;
  if (projectTeams === null) return "waiting";
  const teamId = projectTeams.get(decodeURIComponent(projectId));
  return { to: `/${search}`, ...(teamId === undefined ? {} : { teamId }) };
}

export type ReturnKind = "return:signin" | "return:link" | "return:github" | "return:connector" | "return:signout";

// ルーターより先に戻り先を判定する。順は、サインアウト → ログインをつなぐ → GitHub App を結ぶ → コネクタをつなぐ → サインイン。
// サインインの戻りは、認可コードの付いた戻りと、IdP か Cognito が断った error 付きの戻り（#1157）の両方
export function matchReturn(url: URL): ReturnKind | null {
  if (url.pathname === "/signed-out") return "return:signout";
  if (url.pathname === "/me/logins/return") return "return:link";
  if (url.pathname === "/github/return") return "return:github";
  if (url.pathname === CONNECTOR_RETURN_PATH) return "return:connector";
  const answered = url.searchParams.has("code") || url.searchParams.has("error");
  if (url.pathname === "/" && answered && url.searchParams.has("state")) return "return:signin";
  return null;
}

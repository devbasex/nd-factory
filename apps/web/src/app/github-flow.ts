import { generatePath } from "react-router";
import { myWorkPath, routePath } from "../routes/route-table.ts";

// GitHub App の導入を結ぶ流れの、GitHub へ移ってから始めた所（設定の「チーム」（R9）の GitHub との接続の項目か、セットアップ（R18））へ戻るまでに要る値（docs/nd-factory/detail/projects.md の
// 「プロジェクトとリポジトリ」）。このタブの sessionStorage にだけ置き、その項目が受け取った時に消す。
// 認可コードは、client secret をサーバーだけが持つので、フロントに残っても token に替えられない

/** @internal */
export const GITHUB_FLOW_KEY = "nd.github";

type GithubReturn = { readonly code: string; readonly installationId?: number } | { readonly refused: "cancelled" | "requested" };
// back は戻る先のパス。無ければ設定の「チーム」の GitHub との接続の項目。wanted は、ndf-home の設定から来たときの、GitHub で作成したリポジトリの名前
type GithubFlow = { readonly teamId: string; readonly state: string; readonly back?: string; readonly wanted?: string; readonly returned?: GithubReturn };
type FlowStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** このタブの流れの値を消す。サインアウトも呼ぶ */
export function forgetGithubFlow(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(GITHUB_FLOW_KEY);
}

function readFlow(storage: FlowStorage): GithubFlow | null {
  try {
    const flow = JSON.parse(storage.getItem(GITHUB_FLOW_KEY) ?? "null") as Partial<GithubFlow> | null;
    return typeof flow?.teamId === "string" && typeof flow.state === "string" ? (flow as GithubFlow) : null;
  } catch {
    return null;
  }
}

/** GitHub へ移る直前に呼ぶ。back は戻る先のパスで、アプリの中のパス（/ で始まり // でない）だけを受ける */
export function saveGithubFlow(storage: FlowStorage, teamId: string, state: string, back?: string, wanted?: string | null): void {
  storage.setItem(GITHUB_FLOW_KEY, JSON.stringify({ teamId, state, ...(back === undefined ? {} : { back }), ...(wanted == null ? {} : { wanted }) } satisfies GithubFlow));
}

// 戻る先に使ってよいパスか。ほかのオリジンへ移さない
export const inAppPath = (path: unknown): path is string => typeof path === "string" && path.startsWith("/") && !path.startsWith("//");

function returnOf(params: URLSearchParams): GithubReturn {
  const code = params.get("code");
  if (code !== null && code !== "" && params.get("error") === null) {
    const installationId = Number(params.get("installation_id"));
    return { code, ...(Number.isSafeInteger(installationId) && installationId > 0 ? { installationId } : {}) };
  }
  // 組織の管理者でない人が App を入れようとすると、承認の依頼になり、導入はまだ無い
  return { refused: params.get("setup_action") === "request" ? "requested" : "cancelled" };
}

/** チームの設定の「GitHub App 連携」の項目。back を渡すと、接続が終わったときにそのパスへ戻る */
export const githubSettingsPath = (teamId: string, back?: string): string =>
  `${generatePath(routePath("R9"), { teamId })}?${new URLSearchParams({ item: "github", ...(back === undefined ? {} : { back }) }).toString()}`;

/**
 * GitHub の戻り先（/github/return）の検索の値を保存し、次に開くパスを返す。起動が URL を置き換える前に呼ぶ。
 * この流れの戻りなら始めた所（既定は始めたチームの R9 の GitHub との接続の項目）、始めた記録の無い戻り（GitHub の画面から直に来たなど）なら / を返す
 */
export function keepGithubReturn(storage: FlowStorage, search: string): string {
  const params = new URLSearchParams(search);
  const flow = readFlow(storage);
  if (flow === null || params.get("state") !== flow.state) return "/";
  storage.setItem(GITHUB_FLOW_KEY, JSON.stringify({ ...flow, returned: returnOf(params) } satisfies GithubFlow));
  return inAppPath(flow.back) ? flow.back : githubSettingsPath(flow.teamId);
}

/**
 * 別のウィンドウで開いた GitHub からの戻りを、開いた元のタブへ渡す。元のタブの流れの戻りなら真で、そのウィンドウは閉じてよい。
 * opener は window.opener。元のタブが無いか、ほかのオリジンへ移っていれば偽
 */
export function handGithubReturn(opener: { readonly sessionStorage: FlowStorage } | null, search: string): boolean {
  try {
    return opener !== null && keepGithubReturn(opener.sessionStorage, search) !== "/";
  } catch {
    return false;
  }
}

/** ndf-home の設定から始めた流れの戻りが、受け取りを待っているか。待っていれば、作成したリポジトリの名前（無ければ null）を返す */
export function waitingHomeReturn(storage: FlowStorage): { readonly wanted: string | null } | null {
  const flow = readFlow(storage);
  return flow?.returned === undefined || flow.back !== myWorkPath ? null : { wanted: flow.wanted ?? null };
}

/** 戻りがもう届いているか（別のウィンドウが渡したもの） */
export const hasGithubReturn = (storage: FlowStorage): boolean => readFlow(storage)?.returned !== undefined;

/** そのチームの流れの戻りを 1 度だけ受け取る。認可コードは 1 回しか使えないため、渡したら消す */
export function takeGithubReturn(storage: FlowStorage, teamId: string): (GithubReturn & { readonly state: string }) | null {
  const flow = readFlow(storage);
  if (flow?.returned === undefined || flow.teamId !== teamId) return null;
  forgetGithubFlow(storage);
  return { ...flow.returned, state: flow.state };
}

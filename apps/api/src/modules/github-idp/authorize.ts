import type { HttpResponse } from "@nd-factory/core/dispatch";
import type { GithubIdpConfig } from "./config.ts";
import { jsonResponse, redirectResponse } from "./http.ts";

// 認可の端点。利用者プールが送ったブラウザーの要求を照合し、GitHub の認可へ送る。
// 仲介は認可コードを発行せず、GitHub が利用者プールの戻り先へ返すコードがそのまま使われる

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
// GitHub へ求める範囲。利用者プールが送る scope は渡さない
const GITHUB_SCOPE = "user:email";

// GitHub は再認証の prompt=login を持たないため、アカウントの選びの画面を出させる値へ変える
export function githubPromptOf(prompt: string | undefined): "select_account" | null {
  const asked = prompt?.split(/\s+/) ?? [];
  return asked.includes("login") || asked.includes("select_account") ? "select_account" : null;
}

function urlWith(base: string, params: Readonly<Record<string, string | null | undefined>>): string {
  const url = new URL(base);
  for (const [name, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) url.searchParams.set(name, value);
  }
  return url.href;
}

// 事後条件: 400 は Location を持たない。302 の送り先は GitHub の認可か、照合した利用者プールの戻り先だけ
export function authorizeEndpoint(query: ReadonlyMap<string, string>, config: GithubIdpConfig): HttpResponse {
  const state = query.get("state");
  // 戻り先を確かめる前に要求の中の redirect_uri へ送らないよう、response_type より先に照合する
  if (query.get("client_id") !== config.clientId || query.get("redirect_uri") !== config.redirectUri) {
    return jsonResponse(400, { error: "invalid_request" });
  }
  if (query.get("response_type") !== "code") {
    return redirectResponse(urlWith(config.redirectUri, { error: "unsupported_response_type", state }));
  }
  const challenge = query.get("code_challenge");
  return redirectResponse(
    urlWith(GITHUB_AUTHORIZE_URL, {
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      state,
      scope: GITHUB_SCOPE,
      prompt: githubPromptOf(query.get("prompt")),
      code_challenge: challenge,
      code_challenge_method: challenge === undefined ? undefined : query.get("code_challenge_method"),
    }),
  );
}

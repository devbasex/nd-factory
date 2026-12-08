import { callHttp, type OutboundDeps, type OutboundRequest, type OutboundResult } from "@nd-factory/core/outbound";
import type { ExchangeResult, GithubPort, ReadResult } from "./ports.ts";

// GitHub のポートの中身。交換・/user・/user/emails を callHttp で呼び、応答をポートの結果へ対応づける
// （対応は docs/specifications/github-signin-broker.md の「GitHub の応答の対応」の表）。ログは callHttp の要約だけで、URL・ヘッダー・本文を出さない

const TOKEN_URL = "https://github.com/login/oauth/access_token";
const API_URL = "https://api.github.com";
// GitHub は User-Agent の無い要求を拒む
const USER_AGENT = "nd-factory-github-idp";

const unavailable = { kind: "unavailable" } as const;

function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

// GitHub は交換の拒否を 200 と本文の error で返すため、状態の番号だけで成功にしない。error があれば access_token があっても成功にしない
function exchangeResultOf({ status, body }: OutboundResult): ExchangeResult {
  const { access_token: accessToken, error } = fieldsOf(body);
  if (status === 200) {
    if (typeof error === "string") return { kind: error === "incorrect_client_credentials" ? "client_rejected" : "grant_rejected", error };
    return typeof accessToken === "string" && accessToken !== "" ? { kind: "ok", accessToken } : unavailable;
  }
  if (status === 401) return { kind: "client_rejected" };
  return status >= 400 && status < 500 ? { kind: "grant_rejected" } : unavailable;
}

function userResultOf({ status, body }: OutboundResult): ReadResult<{ readonly id: number }> {
  if (status === 401) return { kind: "token_rejected" };
  const { id } = fieldsOf(body);
  return status === 200 && typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { kind: "ok", value: { id } } : unavailable;
}

function emailResultOf({ status, body }: OutboundResult): ReadResult<{ readonly email: string; readonly verified: boolean } | null> {
  if (status === 401) return { kind: "token_rejected" };
  // スコープ user:email が無い
  if (status === 403 || status === 404) return { kind: "ok", value: null };
  if (status !== 200 || !Array.isArray(body)) return unavailable;
  const { email, verified } = fieldsOf(body.find((entry) => fieldsOf(entry)["primary"] === true));
  // GitHub が true と答えたアドレスだけを検証済みにする
  return { kind: "ok", value: typeof email === "string" && email !== "" ? { email, verified: verified === true } : null };
}

export function createGithubClient(deps: OutboundDeps): GithubPort {
  // GitHub への要求に共通の相手・方針・User-Agent を付けて callHttp を呼ぶ
  const callGithub = (request: Omit<OutboundRequest, "peer" | "headers"> & { readonly headers: Record<string, string> }): Promise<OutboundResult> =>
    callHttp({ ...request, headers: { ...request.headers, "user-agent": USER_AGENT }, peer: "github" }, "http-github", deps);
  const read = (path: string, accessToken: string): Promise<OutboundResult> =>
    callGithub({
      method: "get",
      url: `${API_URL}${path}`,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      idempotent: true,
    });
  return {
    async exchangeCode({ code, clientId, clientSecret, redirectUri, codeVerifier }) {
      const form = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri });
      if (codeVerifier !== undefined) form.set("code_verifier", codeVerifier);
      // 認可コードは 1 回だけ使えるため、冪等でない要求にする
      const result = await callGithub({
        method: "post",
        url: TOKEN_URL,
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        idempotent: false,
      });
      return exchangeResultOf(result);
    },
    readUser: async (accessToken) => userResultOf(await read("/user", accessToken)),
    readPrimaryEmail: async (accessToken) => emailResultOf(await read("/user/emails", accessToken)),
  };
}

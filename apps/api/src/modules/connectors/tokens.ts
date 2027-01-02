import { setTimeout as sleep } from "node:timers/promises";
import type { OauthConnector } from "@nd-factory/contracts/connectors";
import type { ConnectorConnectionRow, ConnectorValueRow } from "@nd-factory/contracts/rows/connectors";
import type { Clock } from "@nd-factory/core/clock";
import { z } from "zod";
import type { ConnectorTokens } from "./cipher.ts";
import { clientOf, type PeerClient } from "./clients.ts";
import { endpointOf, hasEndpoint, postForm } from "./endpoints.ts";
import type { ConnectorRelayDeps } from "./ports.ts";

// 相手の token を読み、要れば更新する（docs/nd-factory/connectors.md の「保管と更新」）。更新するのは、行に「更新中」の印を条件つきで
// 書けた 1 つだけで、ほかは待って読み直す。新しい token は、保存してから返す

/** 本人がつなぎ直すまで使えない */
export class ReauthRequiredError extends Error {
  override name = "ReauthRequiredError";
}
/** 相手が更新に答えない。時を置けば通りうる */
class RefreshUnavailableError extends Error {
  override name = "RefreshUnavailableError";
}

/** 相手が、求めた権限への絞り込みを断った。今の token と接続はそのまま使える */
export class ScopeRefusedError extends Error {
  override name = "ScopeRefusedError";
}

/** access token に求める、データに届く権限。narrow なら、更新のときに、許可のうちこの権限だけを求める */
export type WantedScopes = { readonly scopes: readonly string[]; readonly narrow: boolean };
// つないだアカウントを見分けるためだけの権限。ファイルなどには届かない
const IDENTITY_SCOPES: ReadonlySet<string> = new Set(["openid", "https://www.googleapis.com/auth/userinfo.email"]);
/** アカウントを見分けるための権限を除いた、相手のデータに届く権限。この権限を求める前につないだ接続も、後の接続と同じに扱える */
export const dataScopesOf = (scopes: readonly string[]): string[] => scopes.filter((one) => !IDENTITY_SCOPES.has(one));
/** 相手が返した scope を、データに届く権限の並びにする */
export const scopesOf = ({ scope = "" }: Pick<ConnectorTokens, "scope">): string[] => dataScopesOf(scope.split(" ").filter((one) => one !== ""));

const REFRESH_BEFORE_MS = 5 * 60_000;
// 印がこれより古ければ、更新の途中で落ちたとみなす。更新の要求の全体の期限（http-connector-token の 20 秒）より長くする
const ABANDONED_AFTER_MS = 30_000;
const WAIT_MS = 250;

type TokenDeps = Pick<ConnectorRelayDeps, "store" | "cipher" | "clock" | "log" | "fetch" | "customFetch" | "wait">;

/** 相手の token の応答（認可コードの交換と更新で同じ形） */
export const tokenResponse = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), expires_in: z.number().positive().optional(), scope: z.string().optional(), id_token: z.string().optional() });

/** 暗号文の行に残す、access token の期限の列。相手が期限を返さなければ持たない */
export const expiryOf = (expiresIn: number | undefined, clock: Clock): Pick<ConnectorValueRow, "token_expires_at"> => (expiresIn === undefined ? {} : { token_expires_at: new Date(clock.epochMs() + expiresIn * 1000).toISOString() });

type RefreshOutcome =
  | { readonly kind: "refreshed"; readonly response: z.infer<typeof tokenResponse> }
  // 相手が断った。同じ token では通らない
  | { readonly kind: "rejected" }
  // 呼びすぎで、相手は token を使っていない
  | { readonly kind: "untouched" }
  // 権限の絞り込みだけを断った。token は使われていない
  | { readonly kind: "scope_refused" }
  // 相手が token を使ったか分からない
  | { readonly kind: "uncertain" };

const scopeRefusal = z.object({ error: z.literal("invalid_scope") });

async function requestRefresh(deps: TokenDeps, connector: OauthConnector, client: PeerClient, refreshToken: string, narrowTo: readonly string[]): Promise<RefreshOutcome> {
  // 使い終えた更新用の token を送り直すと、相手が接続ごと取り消しうるので、冪等でない要求として送る
  const { status, body } = await postForm(deps, connector, endpointOf(connector, hasEndpoint(connector, "refresh") ? "refresh" : "token"), client, { grant_type: "refresh_token", refresh_token: refreshToken, ...(narrowTo.length === 0 ? {} : { scope: narrowTo.join(" ") }), ...(connector.resource === undefined ? {} : { resource: connector.resource }) }, false);
  if (status === 429) return { kind: "untouched" };
  if (status === 400 && narrowTo.length > 0 && scopeRefusal.safeParse(body).success) return { kind: "scope_refused" };
  if (status === 400 || status === 401 || status === 403) return { kind: "rejected" };
  const response = tokenResponse.safeParse(body);
  return status === 200 && response.success ? { kind: "refreshed", response: response.data } : { kind: "uncertain" };
}

// seen には、読んだ token と替えた token をすべて足す。呼び手は、相手の応答からこれを伏せる
export type ConnectorTokenSource = {
  /** 使える token。期限の 5 分前を過ぎていれば、更新してから返す */
  current(connector: OauthConnector, connection: ConnectorConnectionRow, seen: ConnectorTokens[]): Promise<ConnectorTokens>;
  /** 相手が 401 で断った access token の代わり。ほかの呼び出しが先に更新していれば、それを返す */
  replace(connector: OauthConnector, connection: ConnectorConnectionRow, seen: ConnectorTokens[], rejected: string): Promise<ConnectorTokens>;
  /** 接続を「再認証が要る」にする。先に変わった接続（つなぎ直した・切断した）には触らない */
  requireReauth(connection: ConnectorConnectionRow): Promise<ReauthRequiredError>;
};

/** access token の期限までの長さ。相手が期限を返していなければ、尽きない */
const leftMsOf = ({ token_expires_at: expiresAt }: ConnectorValueRow, clock: Clock): number => (expiresAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(expiresAt) - clock.epochMs());

/** 更新用の token。更新の URL を持たない相手（許可の先の列を足す前の、自分で足したコネクタ）には、更新用の token があっても送る先が無い */
const refreshTokenOf = (connector: OauthConnector, { refresh_token }: ConnectorTokens): string | undefined => (hasEndpoint(connector, "refresh") || hasEndpoint(connector, "token") ? refresh_token : undefined);

/** wanted を渡すと、current は、今の token の権限が求めるものとちょうど同じときだけ使い回し、違えば更新する。更新で返った権限は、呼び手が scope で確かめる */
export function createTokenSource(deps: TokenDeps, wanted?: WantedScopes): ConnectorTokenSource {
  const { store, cipher, clock, wait = sleep } = deps;

  const isWanted = (tokens: ConnectorTokens): boolean => {
    if (wanted === undefined) return true;
    const held = new Set(scopesOf(tokens));
    return held.size === wanted.scopes.length && wanted.scopes.every((one) => held.has(one));
  };

  async function requireReauth(connection: ConnectorConnectionRow): Promise<ReauthRequiredError> {
    await store.replaceConnection(connection, { ...connection, state: "reauth_required", updated_at: clock.iso() });
    return new ReauthRequiredError("つなぎ直しが要る");
  }

  // 更新に添えるアプリの ID と秘密。チームのアプリの登録か秘密が無ければ、相手へ送らずに「再認証が要る」にする
  async function refreshClient(connection: ConnectorConnectionRow): Promise<PeerClient> {
    const client = await clientOf(deps, connection);
    if (client === null || (connection.app.kind === "team" && client.client_secret === undefined)) throw await requireReauth(connection);
    return client;
  }

  // 「更新中」の印を書けた後の更新。保存した token を返す。ほかの書き手が行を替えていれば null
  async function refresh(connector: OauthConnector, connection: ConnectorConnectionRow, client: PeerClient, before: ConnectorValueRow, claimed: ConnectorValueRow, old: ConnectorTokens & { refresh_token: string }): Promise<ConnectorTokens | null> {
    const outcome = await requestRefresh(deps, connector, client, old.refresh_token, wanted?.narrow === true ? wanted.scopes : []);
    if (outcome.kind === "rejected" || (outcome.kind === "uncertain" && claimed.refresh_retried)) throw await requireReauth(connection);
    if (outcome.kind === "untouched" || outcome.kind === "scope_refused") await store.replaceValue(claimed, before);
    if (outcome.kind === "scope_refused") throw new ScopeRefusedError("相手が権限を絞った token を出さない");
    // uncertain は印を残す。落ちたときと同じく、印が古くなった後の呼び出しが 1 回だけ試し直す
    if (outcome.kind !== "refreshed") throw new RefreshUnavailableError("相手が token の更新に答えない");
    const { access_token, refresh_token = old.refresh_token, expires_in, scope } = outcome.response;
    const tokens = { access_token, refresh_token, ...(scope === undefined ? {} : { scope }) };
    const { refresh_started_at: _started, refresh_retried: _retried, token_expires_at: _expires, ...rest } = claimed;
    const saved = await store.replaceValue(claimed, {
      ...rest,
      ciphertext: await cipher.seal(tokens, { ...rest, connector: connector.id }),
      ...expiryOf(expires_in, clock),
      updated_at: clock.iso(),
    });
    return saved === null ? null : tokens;
  }

  // 接続を読み直し、「更新中」の印を書けたら更新する。ほかの呼び出しが更新しているか先に行を替えたら null（待ったので、読み直してやり直す）
  async function renew(connector: OauthConnector, connection: ConnectorConnectionRow, value: ConnectorValueRow, tokens: ConnectorTokens): Promise<ConnectorTokens | null> {
    // 印を見る前に接続を読み直す。先に更新して断られた呼び出しがあれば、同じ token をもう送らない
    const latest = await store.connection(connection);
    if (latest === null || latest.state === "reauth_required") throw new ReauthRequiredError("つなぎ直しが要る");
    const refresh_token = refreshTokenOf(connector, tokens);
    if (refresh_token === undefined) throw await requireReauth(latest);
    const { refresh_started_at: startedAt } = value;
    if (startedAt !== undefined && clock.epochMs() - Date.parse(startedAt) < ABANDONED_AFTER_MS) {
      await wait(WAIT_MS);
      return null;
    }
    if (startedAt !== undefined && value.refresh_retried) throw await requireReauth(latest);
    // 印を書く前に読む。読めずに落ちても、相手へ送っていない更新の印を残さない
    const client = await refreshClient(latest);
    const claimed = await store.replaceValue(value, { ...value, refresh_started_at: clock.iso(), ...(startedAt === undefined ? {} : { refresh_retried: true }) });
    return claimed === null ? null : await refresh(connector, latest, client, value, claimed, { ...tokens, refresh_token });
  }

  async function usable(connector: OauthConnector, connection: ConnectorConnectionRow, seen: ConnectorTokens[], rejected: string | null): Promise<ConnectorTokens> {
    for (;;) {
      const value = await store.value(connection);
      if (value === null) throw new ReauthRequiredError("相手の token が無い");
      const tokens = await cipher.open(value.ciphertext, { ...value, connector: connector.id });
      seen.push(tokens);
      const leftMs = leftMsOf(value, clock);
      if (rejected === null ? leftMs > REFRESH_BEFORE_MS && isWanted(tokens) : tokens.access_token !== rejected) return tokens;
      // 更新できなければ、期限までは使う
      if (rejected === null && leftMs > 0 && refreshTokenOf(connector, tokens) === undefined) return tokens;
      const renewed = await renew(connector, connection, value, tokens);
      if (renewed === null) continue;
      seen.push(renewed);
      return renewed;
    }
  }

  return {
    current: (connector, connection, seen) => usable(connector, connection, seen, null),
    replace: usable,
    requireReauth,
  };
}

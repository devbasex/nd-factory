import { createOperationClient, httpTransport, type Transport } from "@nd-factory/contracts/client";
import type { ColorTheme, ConversationLanguage, EnvironmentKind, GuideMode } from "@nd-factory/contracts/values";
import { createLogger } from "@nd-factory/core/log";

// サインインの確定（sessions.create）と、起動が読む自分の利用者（users.get）を送り、成功を受け入れるかを照合する。
// どちらも起動が持つ token でそのまま 1 回だけ送り、フロントの送信の口（401 の共通の扱い）を通さない

// first_signin は、初めて見るログインで、まだ利用者を作っていない（「新しく始める」を選ぶと startNew で送り直す）
export type SessionResult = { kind: "ok"; userId: string } | { kind: "first_signin" } | { kind: "unauthorized" } | { kind: "error"; reason: string };

/** 起動が読んだ自分の利用者。display_name は枠のアカウントのメニューに出す名前、locale・time_zone・color_theme は、フロントの言語・時刻帯・配色テーマを決めるアカウントの設定。conversation_language は音声入力の認識の言語に使う。guide_mode は進め方（ビギナーモードか通常モードか）。github_signin は GitHub でサインインできるときだけあり、セットアップの「GitHub のアカウントを用意」を済んだものにする。saas_admin は SaaS オーナーのときだけあり、設定の「SaaS 管理」を出すかと、そこに出す環境の種類を決める */
export type SelfResult =
  | { kind: "ok"; user: { id: string; created_at: string; display_name?: string; locale?: "ja" | "en"; time_zone?: string; color_theme?: ColorTheme; conversation_language?: ConversationLanguage; guide_mode?: GuideMode; github_signin?: true; saas_admin?: { environment_kind: EnvironmentKind | null } } }
  | { kind: "unauthorized" }
  | { kind: "error"; reason: string };

type Failure = { kind: "unauthorized" } | { kind: "error"; reason: string };

const log = createLogger({ request_id: "-", fn: "web", endpoint: "web" });

// 状態コードを持つ呼び出しの口。401 は本文の形によらず unauthorized にするため、状態を呼び出しの口の外で控える
// サインアウトの送信の口（signout.ts の call）も使う
export function clientOf(apiUrl: string, token: string, fetchFn: typeof fetch) {
  const seen = { status: 0 };
  const http = httpTransport({ baseUrl: apiUrl.replace(/\/+$/, ""), fetch: fetchFn, token: async () => token });
  const transport: Transport = async (op, items) => {
    const response = await http(op, items);
    seen.status = response.status;
    return response;
  };
  return { client: createOperationClient(transport), seen };
}

// token・sub・メールアドレスは出さず、結果の種類と理由のコードだけを出す
function failed(operation: string, status: number, reason: string): Failure {
  log.warn("サインインの呼び出しが失敗した", { operation, status, reason });
  return status === 401 ? { kind: "unauthorized" } : { kind: "error", reason };
}

type OneResult<Item> = { ok: true; item: Item } | { ok: false; status: number; reason: string };
type OneCall<Item> = { ok: true; results: OneResult<Item>[] } | { ok: false; status: number; reason: string };

// 1 回だけ送り、要求全体の失敗・最初の結果の失敗・送れなかったことを Failure へ変換し、成功は ok で結果の形へ移す。
// expected は、失敗に数えない結果の理由を結果の形へ移す（移さなければ null）
async function callOnce<Item, R>(
  apiUrl: string,
  token: string,
  fetchFn: typeof fetch,
  operation: string,
  send: (client: ReturnType<typeof clientOf>["client"]) => Promise<OneCall<Item>>,
  ok: (item: Item) => R,
  expected: (reason: string) => R | null = () => null,
): Promise<R | Failure> {
  const { client, seen } = clientOf(apiUrl, token, fetchFn);
  try {
    const result = await send(client);
    if (!result.ok) return failed(operation, seen.status, result.reason);
    const first = result.results[0]!;
    if (first.ok) return ok(first.item);
    return expected(first.reason) ?? failed(operation, first.status, first.reason);
  } catch {
    return failed(operation, 0, "network_error");
  }
}

/** sessions.create を 1 回送る。同じ冪等キーで送り直せる。startNew は、初めて見るログインで利用者を作ることを選んだ（「新しく始める」） */
export async function createSession(apiUrl: string, token: string, idempotencyKey: string, fetchFn: typeof fetch, startNew = false): Promise<SessionResult> {
  return callOnce(
    apiUrl,
    token,
    fetchFn,
    "sessions.create",
    (client) => client.call("sessions.create", [{ idempotency_key: idempotencyKey, ...(startNew ? { start_new: true as const } : {}) }]),
    (item): SessionResult => ({ kind: "ok", userId: item.user_id }),
    (reason): SessionResult | null => (reason === "first_signin" ? { kind: "first_signin" } : null),
  );
}

export async function readSelf(apiUrl: string, token: string, fetchFn: typeof fetch): Promise<SelfResult> {
  return callOnce(
    apiUrl,
    token,
    fetchFn,
    "users.get",
    (client) => client.call("users.get", [{}]),
    ({ user_id: id, created_at, display_name, locale, time_zone, color_theme, conversation_language, guide_mode, logins, saas_admin }): SelfResult => ({
      kind: "ok",
      user: { id, created_at, display_name, locale, time_zone, color_theme, conversation_language, ...(guide_mode === undefined ? {} : { guide_mode }), ...(logins.some((login) => login.idp === "github") ? { github_signin: true } : {}), ...(saas_admin === undefined ? {} : { saas_admin }) },
    }),
  );
}

export type SigninCheck = {
  // サインアウトか連携の解除の途中のフラグがあるか
  flagged: boolean;
  // このタブのメモリにある、サインインの戻りの記録のフィンガープリント
  returnRecord: string | null;
  // 送る（送った）token のフィンガープリント
  sent: string;
  // ログインのキャッシュのセッションのフィンガープリント。キャッシュが無ければ null
  cache: string | null;
};

export type SigninAcceptance = { accept: true } | { accept: false; reason: "flagged" | "no_record" | "cache_mismatch" };

/**
 * サインインの成功を受け入れる照合（signin.md の同じ名前の節）。サインインの錠を持って集めた値で、
 * sessions.create を送る前と、成功を受けた後の 2 回当てる。キャッシュが無いことは失敗に数えない
 */
export function acceptSignin({ flagged, returnRecord, sent, cache }: SigninCheck): SigninAcceptance {
  if (flagged) return { accept: false, reason: "flagged" };
  if (returnRecord === null || returnRecord !== sent) return { accept: false, reason: "no_record" };
  if (cache !== null && cache !== sent) return { accept: false, reason: "cache_mismatch" };
  return { accept: true };
}

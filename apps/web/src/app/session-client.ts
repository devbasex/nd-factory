import { createOperationClient, httpTransport, type Transport } from "@nd-factory/contracts/client";
import { createLogger } from "@nd-factory/core/log";

// サインインの確定（sessions.create）と、起動が読む自分の利用者（users.get）を送り、成功を受け入れるかを照合する。
// どちらも起動が持つ token でそのまま 1 回だけ送り、画面の送信の口（401 の共通の扱い）を通さない

export type SessionResult = { kind: "ok"; userId: string } | { kind: "unauthorized" } | { kind: "error"; reason: string };

/** 起動が読んだ自分の利用者。locale と time_zone は、画面の言語と時刻帯を決める自分の設定 */
export type SelfResult =
  | { kind: "ok"; user: { id: string; created_at: string; locale?: "ja" | "en"; time_zone?: string } }
  | { kind: "unauthorized" }
  | { kind: "error"; reason: string };

type Failure = { kind: "unauthorized" } | { kind: "error"; reason: string };

const log = createLogger({ request_id: "-", fn: "web", endpoint: "web" });

// 状態コードを持つ呼び出しの口。401 は本文の形によらず unauthorized にするため、状態を呼び出しの口の外で控える
function clientOf(apiUrl: string, token: string, fetchFn: typeof fetch) {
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

/** sessions.create を 1 回送る。同じ冪等キーで送り直せる */
export async function createSession(apiUrl: string, token: string, idempotencyKey: string, fetchFn: typeof fetch): Promise<SessionResult> {
  const { client, seen } = clientOf(apiUrl, token, fetchFn);
  try {
    const result = await client.call("sessions.create", [{ idempotency_key: idempotencyKey }]);
    if (!result.ok) return failed("sessions.create", seen.status, result.reason);
    const first = result.results[0]!;
    return first.ok ? { kind: "ok", userId: first.item.user_id } : failed("sessions.create", first.status, first.reason);
  } catch {
    return failed("sessions.create", 0, "network_error");
  }
}

export async function readSelf(apiUrl: string, token: string, fetchFn: typeof fetch): Promise<SelfResult> {
  const { client, seen } = clientOf(apiUrl, token, fetchFn);
  try {
    const result = await client.call("users.get", [{}]);
    if (!result.ok) return failed("users.get", seen.status, result.reason);
    const first = result.results[0]!;
    if (!first.ok) return failed("users.get", first.status, first.reason);
    const { user_id: id, created_at, locale, time_zone } = first.item;
    return { kind: "ok", user: { id, created_at, locale, time_zone } };
  } catch {
    return failed("users.get", 0, "network_error");
  }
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
 * サインインの成功を受け入れる照合（画面の文書の同じ名前の節）。サインインの錠を持って集めた値で、
 * sessions.create を送る前と、成功を受けた後の 2 回当てる。キャッシュが無いことは失敗に数えない
 */
export function acceptSignin({ flagged, returnRecord, sent, cache }: SigninCheck): SigninAcceptance {
  if (flagged) return { accept: false, reason: "flagged" };
  if (returnRecord === null || returnRecord !== sent) return { accept: false, reason: "no_record" };
  if (cache !== null && cache !== sent) return { accept: false, reason: "cache_mismatch" };
  return { accept: true };
}

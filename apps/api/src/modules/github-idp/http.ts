import type { HttpResponse } from "@nd-factory/core/dispatch";

// 仲介の端点の引数の読み取りと応答の組み立て。どの応答も no-store にする

const NO_STORE = { "cache-control": "no-store" } as const;

// application/x-www-form-urlencoded の文字列（問い合わせとフォームの本文）を読む。
// 同じ名前が 2 回出たら拒む（照合した値と別の値を後ろの処理が使わないようにする）
export function readParams(raw: string | undefined): { ok: true; params: ReadonlyMap<string, string> } | { ok: false } {
  const params = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(raw ?? "")) {
    if (params.has(name)) return { ok: false };
    params.set(name, value);
  }
  return { ok: true, params };
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    statusCode: status,
    headers: { ...headers, ...NO_STORE, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function redirectResponse(location: string): HttpResponse {
  return { statusCode: 302, headers: { ...NO_STORE, location }, body: "" };
}

// 誤りの応答。本文は { error } の JSON にする
export function errorResponse(status: number, error: string, headers: Record<string, string> = {}): HttpResponse {
  return jsonResponse(status, { error }, headers);
}

// 一時的に答えられないときの応答（503 temporarily_unavailable）
export function unavailableResponse(): HttpResponse {
  return errorResponse(503, "temporarily_unavailable");
}

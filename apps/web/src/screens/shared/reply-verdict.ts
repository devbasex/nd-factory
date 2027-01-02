import type { Capacity } from "@nd-factory/contracts/capacity";
import type { ScreenIo } from "../../app/operations.ts";
import type { ApiReply, SessionOwner } from "../../offline/api-transport.ts";

// 読み出しの 1 回の応答の扱い。結果に分け、401 を扱い、続きのページをつなぐ。表示の状態と写しは read.ts が持つ

// ---- 応答の分け方 ----

export type ReadVerdict =
  | { kind: "rows" | "empty"; results: readonly unknown[] }
  | { kind: "notFound" }
  // reason は、1 件のアイテムの拒否の理由（API が理由を決めた操作だけが持つ）。capacity は、待っても通らない上限の理由に API が付けたときだけ持つ
  | { kind: "error"; status: number | null; retryAfter: string | null; date: string | null; reason?: string; capacity?: Capacity }
  | { kind: "auth"; reason: string; owner: SessionOwner }
  | { kind: "aborted" };

export type ItemResult = { ok: true; item?: unknown; items?: unknown[]; next_cursor?: string | null } | ({ ok: false; status: number; reason: string; capacity?: Capacity } & ConnectionDetails);

// 待っても通らない上限で断られたときの、今の値・上限・減らし方。API が返したときだけ持つ
export const capacityOf = ({ capacity }: { capacity?: Capacity }): { capacity?: Capacity } => (capacity === undefined ? {} : { capacity });

// コネクタの接続を断られたときの、本人に見せる値。missing_scopes は許可しなかった権限の相手での名前、account は許可したアカウント、company_domains は使える会社のドメイン。API が返したときだけ持つ
export type ConnectionDetails = { missing_scopes?: readonly string[]; account?: string | null; company_domains?: readonly string[] };
export const connectionDetailsOf = ({ missing_scopes, account, company_domains }: ConnectionDetails): ConnectionDetails => ({
  ...(missing_scopes === undefined ? {} : { missing_scopes }),
  ...(account === undefined ? {} : { account }),
  ...(company_domains === undefined ? {} : { company_domains }),
});

// 応答を行あり・空・エラー・見つからない・認証・送っていないに分ける。1 つでもアイテムの 404 があれば見つからない。
// SaaS 管理ページが利用者を 1 回だけ引く読み出しも、この分け方で読む
export function classifyRead(reply: ApiReply, verb: "get" | "list"): ReadVerdict {
  if (reply.kind === "aborted") return { kind: "aborted" };
  if (reply.kind === "network") return { kind: "error", status: null, retryAfter: null, date: null };
  const { result } = reply;
  if (!result.ok) {
    if (reply.status === 401) return { kind: "auth", reason: result.reason, owner: reply.owner };
    return { kind: "error", status: result.status === 0 ? null : result.status, retryAfter: reply.retryAfter, date: reply.date };
  }
  const items = result.results as readonly ItemResult[];
  if (items.some((item) => !item.ok && item.status === 404)) return { kind: "notFound" };
  const refused = items.find((item) => !item.ok);
  if (refused !== undefined && !refused.ok) return { kind: "error", status: null, retryAfter: null, date: reply.date, reason: refused.reason, ...capacityOf(refused) };
  const empty = verb === "list" && items.every((item) => item.ok && (item.items ?? []).length === 0);
  return { kind: empty ? "empty" : "rows", results: items };
}

// ---- 認証 ----

type ScreenAuth = ScreenIo["auth"];

// 401 を、送ったセッションが今のものかで分けて扱う。前のセッションの 401 で今のセッションからサインアウトさせない
export async function handleAuthReply(reply: ApiReply, auth: ScreenAuth, returnTo: string): Promise<"retry" | "signin" | "ignored"> {
  if (reply.kind !== "response" || reply.status !== 401 || reply.result.ok) return "ignored";
  // 送ったセッションが現行でない（切り替えの後に届いた）なら、その応答だけを捨てる
  if (!(await auth.isCurrent(reply.owner))) return "ignored";
  if (reply.result.reason === "session_ended") {
    await auth.sessionEnded(reply.owner);
    return "signin";
  }
  if (await auth.refresh()) return "retry";
  await auth.signin(returnTo);
  return "signin";
}

/** サインインが切れていれば取り直して、1 回だけ送り直す。送れなければ null */
export async function callSigned(call: () => Promise<ApiReply>, { auth, online }: Pick<ScreenIo, "auth" | "online">, returnTo: string): Promise<ApiReply | null> {
  try {
    const reply = await call();
    return (await handleAuthReply(reply, auth, returnTo)) === "retry" && online() ? await call() : reply;
  } catch {
    return null;
  }
}

// ---- ページ ----

// 1 回の応答の値と、続きの位置
export function pageOf(verdict: ReadVerdict): { value: unknown; cursor: string | null } {
  if (verdict.kind !== "rows" && verdict.kind !== "empty") return { value: undefined, cursor: null };
  const first = verdict.results[0] as Extract<ItemResult, { ok: true }> | undefined;
  if (first?.items !== undefined) return { value: first.items, cursor: first.next_cursor ?? null };
  return { value: first?.item, cursor: null };
}

// 続きのページを並びの順を保って足し、上限を超えた最も古い行を落とす。append は新しい順の一覧（末尾が古い）、
// prepend は時系列の昇順で過去へ遡る一覧（先頭が古い）
export function mergePage(prev: unknown[], page: unknown[], order: "append" | "prepend", limit: number | undefined): unknown[] {
  if (order === "append") {
    const merged = [...prev, ...page];
    return limit === undefined ? merged : merged.slice(0, limit);
  }
  const merged = [...page, ...prev];
  return limit === undefined || merged.length <= limit ? merged : merged.slice(merged.length - limit);
}

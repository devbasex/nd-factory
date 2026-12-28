import type { RequestFailure } from "@nd-factory/contracts/client";
import { IDEMPOTENCY_TTL_SECONDS, type ItemOf, type ResultOf } from "@nd-factory/contracts/operation";
import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { type SessionOwner, sameSession } from "../offline/api-transport.ts";
import type { LinkFlow, LinkLogin } from "../screens/me.tsx";
import type { OpNamed, RouteClient, RouteReply } from "./operations.ts";

// ログインをつなぐ 3 つのページの動き（流れの開始・戻りの受け取り・確定。docs/nd-factory/detail/signin.md の「ログインをつなぐ」）。
// 流れの ID・2 つの冪等キー・認可コード・段は、このタブの sessionStorage にだけ置き、流れの終わりの結果を受けるまで消さない。
// 認可コードは、code_verifier をサーバーだけが持つので、フロントに残っても交換に使えない

type Idp = "google" | "github";
type FailedReason = Extract<LinkFlow, { stage: "failed" }>["reason"];

/** @internal */
export const LINK_CACHE_KEY = "nd.link";
// 結果の分からない送信を、続けて送る回数の上限。超えたらキャッシュを残し、次の再開で送り直す
const SEND_LIMIT = 5;
const WAIT_BASE_MS = 1_000;

type LinkCache = {
  link_id: string;
  exchange_key: string;
  confirm_key: string;
  // 開始元の利用者とセッション。違うセッションからは送らない
  user_id: string;
  fingerprint: string;
  expires_at: number;
  // 戻りを受けた後に足す。exchanging は交換を送る段、confirming は「つなぐ」を押して確定を送る段
  code?: string;
  stage?: "exchanging" | "confirming";
};

// 流れを終える 409 の理由と、フロントに出す案内。ほかの拒否はキャッシュを残す
const TERMINAL: Readonly<Record<string, FailedReason>> = {
  link_invalid: "link_invalid",
  already_linked: "already_linked",
  account_unidentifiable: "account_unidentifiable",
  login_not_movable: "login_not_movable",
  state_mismatch: "link_invalid",
};

export type LinkDeps = {
  // R14 のルートのクライアントの送信。入力と結果の型は契約の操作の定義から決まる
  call: RouteClient<"R14">["call"];
  // この端末の今のセッション。読めなければ null
  session: () => Promise<SessionOwner | null>;
  // サインアウトか連携の解除の途中のフラグがある。あれば、届いた応答で保存も遷移もしない
  flagged: () => boolean;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  assign: (url: string) => void;
  online: () => boolean;
  clock: Clock;
  wait: (ms: number) => Promise<void>;
};

const log = createLogger({ request_id: "-", fn: "web", endpoint: "web" });

/** このタブのつなぐ流れのキャッシュを消す。サインアウトも呼ぶ */
export function forgetLinkCache(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(LINK_CACHE_KEY);
}

function readCache(storage: LinkDeps["storage"]): LinkCache | null {
  const raw = storage.getItem(LINK_CACHE_KEY);
  if (raw === null) return null;
  try {
    const cache = JSON.parse(raw) as Partial<LinkCache> | null;
    if (typeof cache?.link_id === "string" && typeof cache.expires_at === "number") return cache as LinkCache;
  } catch {
    // 読めない値は、下で消す
  }
  forgetLinkCache(storage);
  return null;
}

const writeCache = (storage: LinkDeps["storage"], cache: LinkCache) => storage.setItem(LINK_CACHE_KEY, JSON.stringify(cache));

type LinkOp = "login_links.create" | "logins.create";
// 操作のアイテムの結果（契約の定義から作る）か、要求の拒否
type Item<N extends LinkOp> = ResultOf<OpNamed<N>> | RequestFailure;

// 応答を、アイテムの結果か、送り直すか、送っていないかに分ける
function itemOf<N extends LinkOp>(reply: RouteReply<N>): Item<N> | "retry" | "aborted" {
  if (reply.kind === "network") return "retry";
  if (reply.kind === "aborted") return "aborted";
  const { result } = reply;
  if (!result.ok) {
    if (reply.status === 429 || reply.status >= 500 || result.status === 0) return "retry";
    return { ok: false, status: reply.status, reason: result.reason };
  }
  const first: Item<N> | undefined = result.results[0];
  if (first === undefined) return "retry";
  // 断りの理由と状態だけを読む。結果の型は呼んだ操作の定義のまま返す
  const refused = first as Item<LinkOp>;
  if (!refused.ok && (refused.reason === "in_progress" || refused.status === 429 || refused.status >= 500)) return "retry";
  return first;
}

// 流れの ID・冪等キー・認可コードは出さず、操作と理由のコードだけを出す
const warn = (operation: string, status: number, reason: string) => log.warn("ログインをつなぐ呼び出しが断られた", { operation, status, reason });

/** つなぐ IdP を選んだ。流れを作り、キャッシュを保存してから IdP の認可の URL へ移る @internal */
export async function startLink(deps: LinkDeps, idp: Idp): Promise<"redirected" | "unavailable"> {
  const session = deps.online() && !deps.flagged() ? await deps.session() : null;
  if (session === null) return "unavailable";
  const reply = itemOf(await deps.call("login_links.create", [{ idp, idempotency_key: newIdempotencyKey(deps.clock) }]));
  if (typeof reply === "string") return "unavailable";
  if (!reply.ok) {
    warn("login_links.create", reply.status, reply.reason);
    return "unavailable";
  }
  // 応答を待つ間にサインアウトが始まったか、セッションが替わったら、流れを捨てて保存も遷移もしない
  const now = deps.flagged() ? null : await deps.session();
  if (now === null || deps.flagged() || !sameSession(now, session)) return "unavailable";
  const { link_id, authorization_url } = reply.item;
  writeCache(deps.storage, {
    link_id,
    exchange_key: newIdempotencyKey(deps.clock),
    confirm_key: newIdempotencyKey(deps.clock),
    user_id: session.userId,
    fingerprint: session.fingerprint,
    expires_at: deps.clock.epochMs() + IDEMPOTENCY_TTL_SECONDS * 1000,
  });
  deps.assign(authorization_url);
  return "redirected";
}

type LoginResult = Extract<ResultOf<OpNamed<"logins.create">>, { ok: true }>["item"];
type Sent = { kind: "ok"; item: LoginResult } | { kind: "failed"; reason: FailedReason } | { kind: "pending" } | { kind: "gone" };

// 同じアイテムと同じ冪等キーで、結果が出るまで間を空けて送り直す。送るたびに、キャッシュが今のセッションのもので
// 期限の前であることを照合し、外れたキャッシュは送らずに消す
async function send(deps: LinkDeps, linkId: string, item: ItemOf<OpNamed<"logins.create">>): Promise<Sent> {
  for (let tried = 0; tried < SEND_LIMIT; tried += 1) {
    if (tried > 0) await deps.wait(WAIT_BASE_MS * 2 ** (tried - 1));
    const session = await deps.session();
    const cache = readCache(deps.storage);
    if (cache === null || cache.link_id !== linkId) return { kind: "gone" };
    const other = session !== null && (session.userId !== cache.user_id || session.fingerprint !== cache.fingerprint);
    if (other || deps.clock.epochMs() >= cache.expires_at) {
      forgetLinkCache(deps.storage);
      return { kind: "gone" };
    }
    // セッションを読めない間とサインアウトの途中は照合できないので送らず、キャッシュは残す
    if (session === null || deps.flagged()) return { kind: "pending" };
    const reply = itemOf(await deps.call("logins.create", [item]));
    if (reply === "retry") continue;
    if (reply === "aborted") return { kind: "pending" };
    if (reply.ok) return { kind: "ok", item: reply.item };
    warn("logins.create", reply.status, reply.reason);
    const reason = reply.status === 409 ? TERMINAL[reply.reason] : undefined;
    if (reason === undefined) throw new Error("ログインをつなげない");
    forgetLinkCache(deps.storage);
    return { kind: "failed", reason };
  }
  return { kind: "pending" };
}

// キャッシュの段のアイテムを送る。戻りを受けていなければ何も送らない
async function resumeLink(deps: LinkDeps): Promise<LinkFlow | null> {
  const cache = readCache(deps.storage);
  if (cache?.stage === undefined) return null;
  const { link_id: id, stage, code } = cache;
  if (stage === "exchanging" && (code === undefined || code === "")) {
    forgetLinkCache(deps.storage);
    return null;
  }
  const sent = await send(
    deps,
    id,
    stage === "exchanging"
      ? { state: id, code: code ?? "", idempotency_key: cache.exchange_key }
      : { state: id, confirm: true, idempotency_key: cache.confirm_key },
  );
  switch (sent.kind) {
    case "gone":
      return null;
    case "pending":
      return { id, stage };
    case "failed":
      return { id, stage: "failed", reason: sent.reason };
    case "ok": {
      const result = sent.item;
      // 交換の成功は確認待ちで、まだ結んでいない
      // move は、別の利用者に結ばれたアカウント（ログインの移し）のときだけ持つ
      if (stage === "exchanging" && !result.linked)
        return { id, stage: "confirm_ready", idp: result.idp, accountLabel: result.account_label, ...(result.move === undefined ? {} : { move: { remaining: result.move.remaining } }) };
      forgetLinkCache(deps.storage);
      return { id, stage: "linked" };
    }
  }
}

/**
 * 連携の戻り先の検索の値の認可コードを、交換を送る段としてキャッシュへ保存する。起動が URL を置き換える前に呼び、
 * 読み込みの途中で再読み込みしても再開で交換を送れるようにする。流れの合わない戻りは何も書かず、ページの受け取りで案内する
 */
export function keepLinkReturn(storage: LinkDeps["storage"], search: string): void {
  const params = new URLSearchParams(search);
  const code = params.get("code");
  if (params.get("error") !== null || code === null || code === "") return;
  const cache = readCache(storage);
  if (cache === null || cache.stage !== undefined || params.get("state") !== cache.link_id) return;
  writeCache(storage, { ...cache, code, stage: "exchanging" });
}

/** 連携の戻り先で受けた検索の値。流れが合えば交換を送り、確認待ちのアカウントを返す @internal */
export async function handleLinkReturn(deps: LinkDeps, search: string): Promise<LinkFlow | null> {
  const params = new URLSearchParams(search);
  const error = params.get("error");
  const code = params.get("code");
  const cache = readCache(deps.storage);
  const failed = (reason: FailedReason): LinkFlow => {
    forgetLinkCache(deps.storage);
    return { id: cache?.link_id ?? "", stage: "failed", reason };
  };
  // 利用者の拒否か IdP のエラー。error_description はフロントにもログにも出さない
  if (error !== null || code === null || code === "") return failed(error === "access_denied" ? "cancelled" : "refused");
  if (cache === null || params.get("state") !== cache.link_id) return failed("link_invalid");
  // 起動が保存済みなら、その段のまま送る
  if (cache.stage === undefined) writeCache(deps.storage, { ...cache, code, stage: "exchanging" });
  return resumeLink(deps);
}

/** 利用者が「つなぐ」を押した。段を保存してから確定を送る。読み直しの後は、この段からだけ確定を送り直す @internal */
export async function confirmLink(deps: LinkDeps): Promise<LinkFlow | null> {
  const cache = readCache(deps.storage);
  if (cache?.stage === undefined) return null;
  writeCache(deps.storage, { ...cache, stage: "confirming" });
  return resumeLink(deps);
}

/** R14 へ渡す入口。returned は起動が連携の戻り先で受けた検索の値で、最初の再開だけで使う */
export function createLinkLogin(deps: LinkDeps, returned?: string): LinkLogin {
  let search = returned ?? null;
  let running: Promise<LinkFlow | null> | null = null;
  // 重なった呼び出しは、進行中の 1 つにまとめる
  const once = (run: () => Promise<LinkFlow | null>) => (running ??= run().finally(() => (running = null)));
  return {
    start: (idp) => startLink(deps, idp),
    resume: () =>
      once(() => {
        const received = search;
        search = null;
        return received === null ? resumeLink(deps) : handleLinkReturn(deps, received);
      }),
    confirm: () => once(() => confirmLink(deps)),
    // 確定を送った後は、結果を受けるまでキャッシュを残す（連携が成功して応答だけを失ったとき、再開で結果を確かめる）
    cancel: async () => {
      if (readCache(deps.storage)?.stage !== "confirming") forgetLinkCache(deps.storage);
    },
  };
}

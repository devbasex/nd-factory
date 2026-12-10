import { IDEMPOTENCY_TTL_SECONDS } from "@nd-factory/contracts/operation";
import type { Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import type { ApiReply, SessionOwner } from "../offline/api-transport.ts";
import type { LinkFlow, LinkLogin } from "../screens/me.tsx";

// ログインをつなぐ 3 つの画面の動き（流れの開始・戻りの受け取り・確定。docs/design/detail.md の verifyLoginToLink）。
// 流れの ID・2 つの冪等キー・認可コード・段は、このタブの sessionStorage にだけ置き、流れの終わりの結果を受けるまで消さない。
// 認可コードは、code_verifier をサーバーだけが持つので、画面に残っても交換に使えない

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

// 流れを終える 409 の理由と、画面に出す案内。ほかの拒否はキャッシュを残す
const TERMINAL: Readonly<Record<string, FailedReason>> = {
  link_invalid: "link_invalid",
  already_linked: "already_linked",
  account_unidentifiable: "account_unidentifiable",
  state_mismatch: "link_invalid",
};

export type LinkDeps = {
  // R14 のルートのクライアントの送信
  call: (name: "login_links.create" | "logins.create", items: readonly [Record<string, unknown>]) => Promise<ApiReply>;
  // この端末の今のセッション。読めなければ null
  session: () => Promise<SessionOwner | null>;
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

type Item = { ok: true; item: unknown } | { ok: false; status: number; reason: string };

// 応答を、アイテムの結果か、送り直すか、送っていないかに分ける
function itemOf(reply: ApiReply): Item | "retry" | "aborted" {
  if (reply.kind === "network") return "retry";
  if (reply.kind === "aborted") return "aborted";
  const { result } = reply;
  if (!result.ok) {
    if (reply.status === 429 || reply.status >= 500 || result.status === 0) return "retry";
    return { ok: false, status: reply.status, reason: result.reason };
  }
  const first = result.results[0] as Item | undefined;
  if (first === undefined) return "retry";
  if (!first.ok && (first.reason === "in_progress" || first.status === 429 || first.status >= 500)) return "retry";
  return first;
}

// 流れの ID・冪等キー・認可コードは出さず、操作と理由のコードだけを出す
const warn = (operation: string, status: number, reason: string) => log.warn("ログインをつなぐ呼び出しが断られた", { operation, status, reason });

/** つなぐ IdP を選んだ。流れを作り、キャッシュを保存してから IdP の認可の URL へ移る @internal */
export async function startLink(deps: LinkDeps, idp: Idp): Promise<"redirected" | "unavailable"> {
  const session = deps.online() ? await deps.session() : null;
  if (session === null) return "unavailable";
  const reply = itemOf(await deps.call("login_links.create", [{ idp, idempotency_key: newIdempotencyKey(deps.clock) }]));
  if (typeof reply === "string") return "unavailable";
  if (!reply.ok) {
    warn("login_links.create", reply.status, reply.reason);
    return "unavailable";
  }
  const { link_id, authorization_url } = reply.item as { link_id: string; authorization_url: string };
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

type Sent = { kind: "ok"; item: unknown } | { kind: "failed"; reason: FailedReason } | { kind: "pending" } | { kind: "gone" };

// 同じアイテムと同じ冪等キーで、結果が出るまで間を空けて送り直す。送るたびに、キャッシュが今のセッションのもので
// 期限の前であることを照合し、外れたキャッシュは送らずに消す
async function send(deps: LinkDeps, linkId: string, item: Record<string, unknown>): Promise<Sent> {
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
    // セッションを読めない間は照合できないので送らず、キャッシュは残す
    if (session === null) return { kind: "pending" };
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
  const { link_id: id, stage } = cache;
  const sent = await send(
    deps,
    id,
    stage === "exchanging"
      ? { state: id, code: cache.code, idempotency_key: cache.exchange_key }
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
      const result = sent.item as { idp: Idp; account_label: string; linked: boolean };
      // 交換の成功は確認待ちで、まだ結んでいない
      if (stage === "exchanging" && !result.linked) return { id, stage: "confirm_ready", idp: result.idp, accountLabel: result.account_label };
      forgetLinkCache(deps.storage);
      return { id, stage: "linked" };
    }
  }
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
  // 利用者の拒否か IdP のエラー。error_description は画面にもログにも出さない
  if (error !== null || code === null || code === "") return failed(error === "access_denied" ? "cancelled" : "refused");
  if (cache === null || params.get("state") !== cache.link_id) return failed("link_invalid");
  writeCache(deps.storage, { ...cache, code, stage: "exchanging" });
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
    cancel: async () => forgetLinkCache(deps.storage),
  };
}

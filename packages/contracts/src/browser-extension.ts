import { z } from "zod";
import { serviceCookies } from "./connector-login.ts";
import { idOf } from "./ids.ts";
import { authPublicKey } from "./rows/local/ndf-auths.ts";
import { connectorId } from "./rows/connectors.ts";
import { askedBrowserOrigins, localBrowserOrigins } from "./rows/users.ts";

// フロントのページと、手元の Chrome の拡張機能のやり取りの形（docs/nd-factory/detail/browser-extension.md の「公開鍵のやり取り」と docs/nd-factory/local-browser.md の「つなぐときのやり取り」）。
// どちらも window.postMessage で、ページが自分の窓へ送る。答えるのは、利用者が拡張機能に足したオリジンのページにだけである

/** ページから拡張機能へ: 公開鍵を求める。フォルダーに書いた新しいファイルで動き直すよう頼む。すべてのサイトを許し済みかを問う。コネクタの種類のサービスの Cookie を求める */
export type ExtensionRequest = { type: "nd-extension:public-key-request" } | { type: "nd-extension:reload-request" } | { type: "nd-extension:allowed-request" } | CookiesRequest;
/** オリジンは指せない。拡張機能が、束ねた一覧（generated/connector-logins.json）から引く */
export type CookiesRequest = { type: "nd-extension:cookies-request"; connector: string };

/** 拡張機能からページへ: 拡張機能の公開鍵。登録の `local_browsers.create` にそのまま渡せる */
export const extensionAnswer = z.strictObject({ type: z.literal("nd-extension:public-key"), public_key: authPublicKey });

/** 拡張機能からページへ: いつ読み込み直すか。disconnected は Chrome の操作のための接続が切れた後、unchanged は、読み込んだフォルダーのバージョンが動いているものと同じなので読み込み直さない */
export const extensionReload = z.strictObject({ type: z.literal("nd-extension:reload"), when: z.enum(["now", "disconnected", "unchanged"]) });
export type ExtensionReload = z.infer<typeof extensionReload>;

/** 拡張機能からページへ: 本人が、このオリジンの nd-factory に、すべてのサイトの操作を許し済みか。許し済みなら、つなぐときに窓を出さない */
export const extensionAllowed = z.strictObject({ type: z.literal("nd-extension:allowed"), all_sites: z.boolean() });

/** 拡張機能からページへ: サービスの Cookie（docs/nd-factory/connectors.md の「ログインの型」）。unknown は、拡張機能の束ねた一覧に無い種類、failed は読めなかった */
export const extensionCookies = z.discriminatedUnion("outcome", [
  z.strictObject({ type: z.literal("nd-extension:cookies"), connector: connectorId, outcome: z.literal("read"), cookies: serviceCookies }),
  z.strictObject({ type: z.literal("nd-extension:cookies"), connector: connectorId, outcome: z.enum(["unknown", "failed"]) }),
]);
export type ExtensionCookies = z.infer<typeof extensionCookies>;
export type ExtensionAnswer = z.infer<typeof extensionAnswer> | ExtensionReload | z.infer<typeof extensionAllowed> | ExtensionCookies;

// ---- Chrome の操作。コンテナの中の CDP の口が頼み、拡張機能が判定して答える。中継では packages/core の browser-relay.ts が運ぶ ----

const tab = z.int().min(0);
// タブの中の埋め込みなどの CDP のセッション。タブそのものは null
const cdpSession = z.string().min(1).max(200).nullable();
// `<領域>.<命令>`。どの命令を受けるかは Chrome が決める
const cdpMethod = z.string().max(100).regex(/^[A-Za-z]+\.[A-Za-z]+$/);
const cdpParams = z.record(z.string(), z.unknown());
const tabView = { tab, url: z.string(), title: z.string() };

/** 拡張機能への頼み。command は、chrome.debugger が受けるどの命令も運ぶ */
export const browserRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("tabs") }),
  z.strictObject({ op: z.literal("open"), url: z.union([z.literal("about:blank"), z.url({ protocol: /^https?$/ })]) }),
  z.strictObject({ op: z.literal("close"), tab }),
  z.strictObject({ op: z.literal("command"), tab, session: cdpSession, method: cdpMethod, params: cdpParams }),
]);
export type BrowserRequest = z.infer<typeof browserRequest>;

/** 中継を通る頼み。finish は、AI が使い終わった（`nd-browser close`）知らせで、フロントが受けて切る。拡張機能へは渡さない */
export const relayedBrowserRequest = z.union([browserRequest, z.strictObject({ op: z.literal("finish") })]);
export type RelayedBrowserRequest = z.infer<typeof relayedBrowserRequest>;

/** 断った理由。invalid は形が違う頼み（前の版の拡張機能では、知らない命令も）、tab は操作の外のタブ、origin は開かないページ（足していない nd-factory など）、failed は Chrome が返した誤り */
export const browserRefusal = z.enum(["invalid", "tab", "origin", "failed"]);

/** 頼み 1 つへの答え。tabs は操作してよいタブの全部、open は開いたタブ、command は result に Chrome の答え */
export const browserReply = z.union([
  z.strictObject({ ok: z.literal(true), tabs: z.array(z.strictObject(tabView)) }),
  z.strictObject({ ok: z.literal(true), tab }),
  z.strictObject({ ok: z.literal(true), result: cdpParams }),
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), error: browserRefusal, message: z.string().max(1_000).optional() }),
]);
export type BrowserReply = z.infer<typeof browserReply>;

/** 頼みによらない知らせ。操作してよいタブの増減と、CDP のイベント */
export const browserEvent = z.discriminatedUnion("event", [
  z.strictObject({ event: z.literal("tab_opened"), ...tabView }),
  z.strictObject({ event: z.literal("tab_closed"), tab }),
  z.strictObject({ event: z.literal("cdp"), tab, session: cdpSession, method: z.string().min(1).max(100), params: cdpParams }),
]);
export type BrowserEvent = z.infer<typeof browserEvent>;

/**
 * 中継の両端が、途切れをまたいで続きを合わせる通（docs/nd-factory/detail/nd-browser.md の「途切れをまたぐ流れ」）。received は、相手から受けた頼み・答え・知らせの数。
 * stream のあるものは名乗りで、つなぐたびに初めに送る。over のあるものは、途切れたのでなく終わらせる知らせ。どちらも無いものは、受け取った数の知らせ
 */
export const browserStreamNote = z.strictObject({ stream: z.string().min(1).max(64).optional(), over: z.literal(true).optional(), received: z.int().min(0) });
export type BrowserStreamNote = z.infer<typeof browserStreamNote>;

// ---- つなぐときのやり取り。どの通も接続の ID を持ち、違う接続の通を捨てられる ----

const connection = { connection_id: idOf("bcn") };
/** API が出す 1 回だけの値（32 バイトの base64url） */
export const browserChallenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** P-256 の署名（r と s をつないだ 64 バイトの base64url） */
export const browserSignature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const channel = z.int().min(1).max(0xffff_ffff);

/** 切れた理由。refused は拡張機能の窓で断った、busy は別のページか別の会話がこの Chrome を使う、page は本人がフロントから終わりにした（「切断」）、finished は AI が使い終わった（`nd-browser close`。前の版のフロントは page と知らせる）、icon はアイコンの「切断」、banner は Chrome の帯の「キャンセル」、failed はほかの誤り */
export const browserDisconnectReason = z.enum(["refused", "busy", "page", "finished", "icon", "banner", "failed"]);

/** ページから拡張機能へ。connect は、つなぐときと、つないだ後に頼みが増えたときに送る。origins は AI が開くと言ったサイトで、空でもよく、操作できる範囲を決めない。操作を許すのは拡張機能の窓である */
export const connectionRequest = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("nd-extension:signature-request"), ...connection, challenge: browserChallenge }),
  z.strictObject({ type: z.literal("nd-extension:connect"), ...connection, origins: localBrowserOrigins }),
  z.strictObject({ type: z.literal("nd-extension:command"), ...connection, channel, request: browserRequest }),
  z.strictObject({ type: z.literal("nd-extension:disconnect"), ...connection }),
]);
export type ConnectionRequest = z.infer<typeof connectionRequest>;

/** 拡張機能からページへ。scope は頼まれたオリジンと操作できるタブの数で、つながったときと変わったときに送る。タブの題と URL は載せない */
export const connectionAnswer = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("nd-extension:signature"), ...connection, signature: browserSignature }),
  z.strictObject({ type: z.literal("nd-extension:scope"), ...connection, origins: askedBrowserOrigins, tab_count: z.int().min(0) }),
  z.strictObject({ type: z.literal("nd-extension:reply"), ...connection, channel, reply: browserReply }),
  z.strictObject({ type: z.literal("nd-extension:event"), ...connection, event: browserEvent }),
  z.strictObject({ type: z.literal("nd-extension:disconnected"), ...connection, reason: browserDisconnectReason }),
]);
export type ConnectionAnswer = z.infer<typeof connectionAnswer>;

/**
 * 拡張機能が署名し、API が確かめる文（ECDSA P-256・SHA-256）。origin は、拡張機能では Chrome が知らせるページのオリジン、API ではフロントのオリジンを入れる。
 * ページの申告を使わないので、偽の nd-factory のページが本物の値への署名を集めても、本物の API では通らない
 */
export const connectionSignatureText = (origin: string, connectionId: string, challenge: string): string => ["nd-factory/browser-connection/v1", origin, connectionId, challenge].join("\n");

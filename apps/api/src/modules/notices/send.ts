import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import type { DestinationRow, NoticeRow } from "@nd-factory/contracts/rows/notices";
import { callHttp, type OutboundDeps, type OutboundResult } from "@nd-factory/core/outbound";
import { generateRequestDetails } from "web-push";
import { type Language, type Message, noticeText, slackPlain } from "./text.ts";

// 通知先 1 つへ送る。宛先の値は秘密の器からだけ読み、ログに出さない

// sent: 届けた。invalid: 購読が切れた。failed: 相手が宛先の誤りを返した。unreachable: 今は送れない（通知先は変えない）。
// unknown: 時間切れか相手の障害で、届いたか分からない（通知先は変えない）
export type SendResult = "sent" | "invalid" | "failed" | "unreachable" | "unknown";

export type SenderDeps = {
  readonly secret: (name: string) => Promise<string>;
  // VAPID の公開鍵と、秘密鍵の器の ARN。Web Push を設定していない設置では null
  readonly vapid: { readonly publicKey: string; readonly privateKeyId: string } | null;
  readonly webOrigin: string;
  readonly outbound: OutboundDeps;
};

// 2 つの値がそろわなければ null（Web Push を設定していない設置）
export function vapidOf(env: Readonly<Record<string, string | undefined>>): SenderDeps["vapid"] {
  const publicKey = env[API_ENV_NAMES.vapidPublicKey];
  const privateKeyId = env[API_ENV_NAMES.vapidPrivateKeyId];
  return publicKey && privateKeyId ? { publicKey, privateKeyId } : null;
}

export type Sender = (to: DestinationRow, message: Message, language: string | undefined) => Promise<SendResult>;

// 通知から開くページの URL。ID だけを持ち、notice は開いたページが既読にする通知。
// 依頼は「承認待ち・問い合わせ」（R16）のその行の詳細を開く。行の鍵はフロントの approvalKey（apps/web の bell-items.ts）と同じ形にする
export function noticeUrl(webOrigin: string, row: Pick<NoticeRow, "target_id" | "notice_id">): string {
  // 所有PC の知らせは、そのマシンの所有PC を開く
  if (row.target_id.startsWith("mch_")) return `${webOrigin}/me/machines?${new URLSearchParams({ machine: row.target_id, notice: row.notice_id })}`;
  // 多要素認証の変更は、設定の「多要素認証」を開く。既読にするページが無いので、通知の ID を添えない
  if (row.target_id.startsWith("usr_")) return `${webOrigin}/me?item=mfa`;
  // 認証の依頼は、コネクタの認証ができる、設定の「プラグイン」を開く（中継が AI に返す URL と同じ）。既読にするページが無いので、通知の ID を添えない
  if (row.target_id.startsWith("car_")) return `${webOrigin}/me?item=plugins`;
  // 廃止したスプリントの通知（#632）は、開くページがもう無いので最初のページを開く
  if (!row.target_id.startsWith("apr_")) return `${webOrigin}/?notice=${row.notice_id}`;
  return `${webOrigin}/approvals?${new URLSearchParams({ item: `approval:${row.target_id}`, notice: row.notice_id })}`;
}

// 開いたページが、どの種類の通知から来たかを既読の要求に添えられるよう、URL に種類を足す。開いたページが既読にしない URL（まとめ・試し・所有PC の知らせ）は変えない
function openedFrom({ url, kind: noticed }: Message, kind: DestinationRow["kind"]): string {
  const opened = new URL(url);
  if (noticed === "storage" || noticed === "front" || !opened.searchParams.has("notice")) return url;
  opened.searchParams.set("via", kind);
  return opened.href;
}

// 題を持たない通知（試し・まとめた 1 通）の、Web Push の題
const SERVICE_NAME = "nd-factory";

// できてから 60 分を過ぎた通知は送らない。Web Push の配信の側にも同じ時間で捨てさせる
const NOTICE_TTL_MS = 3_600_000;
// 確かめの依頼は 5 分で切れるので、通知も 5 分で捨てる（docs/nd-factory/mfa-phone.md の「知らせる先」）
const MFA_REQUEST_TTL_MS = 300_000;
export const noticeTtlMs = (kind: Message["kind"]): number => (kind === "mfa_request" ? MFA_REQUEST_TTL_MS : NOTICE_TTL_MS);

// 届いたか分からない失敗でも送り直す（同じ通知が 2 度届いても、届かないよりよい）。試しは人がフロントで待つので、API の関数の期限に収める
const repeatable = (message: Message): boolean => message.kind !== "test";

// 宛先の誤りでない失敗を分ける。一時の失敗のうち、届いていないと言い切れるのは 429 だけ
const undelivered = ({ status, class: result }: OutboundResult): SendResult => (result === "rejected" || status === 429 ? "unreachable" : "unknown");

export function createSender(deps: SenderDeps): Sender {
  const push = async (to: DestinationRow, message: Message, language: Language): Promise<SendResult> => {
    if (deps.vapid === null) return "unreachable";
    const { endpoint, p256dh, auth } = JSON.parse(await deps.secret(to.secret_name)) as { endpoint: string; p256dh: string; auth: string };
    const text = noticeText(message, language, to);
    const { headers, body } = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify({ title: text.title ?? SERVICE_NAME, body: text.body, url: message.url, tag: message.tag, kind: message.kind }), {
      TTL: noticeTtlMs(message.kind) / 1000,
      urgency: "high",
      vapidDetails: { subject: deps.webOrigin, publicKey: deps.vapid.publicKey, privateKey: await deps.secret(deps.vapid.privateKeyId) },
    });
    // 長さは送り手が付ける
    const { "Content-Length": _length, ...rest } = headers as Record<string, unknown>;
    const answer = await callHttp(
      { method: "post", url: endpoint, headers: Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, String(v)])), body, idempotent: repeatable(message), peer: "push" },
      "http-notify",
      deps.outbound,
    );
    return answer.class === "ok" ? "sent" : answer.status === 404 || answer.status === 410 ? "invalid" : undelivered(answer);
  };
  const slack = async (to: DestinationRow, message: Message, language: Language): Promise<SendResult> => {
    const { webhook_url } = JSON.parse(await deps.secret(to.secret_name)) as { webhook_url: string };
    const { title, body } = noticeText(message, language, to);
    const lines = [...(title === null ? [] : [title]), body].map(slackPlain);
    const answer = await callHttp(
      { method: "post", url: webhook_url, body: { text: [...lines, message.url].join("\n") }, idempotent: repeatable(message), peer: "slack" },
      "http-notify",
      deps.outbound,
    );
    // 408 と 429 は宛先の誤りでなく、時を置けば通る
    const { status } = answer;
    return answer.class === "ok" ? "sent" : status >= 400 && status < 500 && status !== 408 && status !== 429 ? "failed" : undelivered(answer);
  };
  return async (to, message, locale) => {
    const language: Language = locale?.startsWith("en") === true ? "en" : "ja";
    try {
      return await (to.kind === "web_push" ? push : slack)(to, { ...message, url: openedFrom(message, to.kind) }, language);
    } catch (error) {
      // 1 つの通知先の失敗で、ほかの通知先を止めない
      deps.outbound.log.error("通知先へ送れない", { kind: to.kind, error: error instanceof Error ? error.name : "unknown" });
      return "unreachable";
    }
  };
}

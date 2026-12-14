import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import type { DestinationRow, NoticeRow } from "@nd-factory/contracts/rows/notices";
import { callHttp, type OutboundDeps, type OutboundResult } from "@nd-factory/core/outbound";
import { generateRequestDetails } from "web-push";

// 通知先 1 つへ送る。宛先の値は秘密の器からだけ読み、ログに出さない

// sent: 届けた。invalid: 購読が切れた。failed: 相手が宛先の誤りを返した。unreachable: 今は送れない（通知先は変えない）。
// unknown: 時間切れか相手の障害で、届いたか分からない（通知先は変えない）
export type SendResult = "sent" | "invalid" | "failed" | "unreachable" | "unknown";

type Message = { readonly kind: NoticeRow["kind"] | "test"; readonly url: string; readonly tag: string };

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

type Language = "ja" | "en";

// Web Push はロック画面に出て、端末を見た人がだれでも読めるので、どの通知でも同じ文にする
const PUSH_TEXT: Record<Language, string> = { ja: "新しい通知があります", en: "You have a new notification" };

// Slack の文は種類だけを伝える。プロジェクト・リポジトリの名前と課題の題を入れない
const SLACK_TEXT: Record<Language, Record<Message["kind"], string>> = {
  ja: { approval: "承認を待っている依頼があります。", sprint_finished: "スプリントが終わりました。", sprint_stopped: "止まった課題があります。", cap_reached: "月の上限額に達しました。", test: "通知のテストです。" },
  en: { approval: "A request is waiting for your approval.", sprint_finished: "A sprint has finished.", sprint_stopped: "An issue has stopped.", cap_reached: "The monthly spend cap has been reached.", test: "This is a test notification." },
};

// 通知から開く画面の URL。ID だけを持ち、notice は開いた画面が既読にする通知
export function noticeUrl(webOrigin: string, row: Pick<NoticeRow, "project_id" | "target_id" | "notice_id">): string {
  const page = row.target_id.startsWith("apr_") ? "approvals" : "sprints";
  return `${webOrigin}/p/${row.project_id}/${page}/${row.target_id}?notice=${row.notice_id}`;
}

// できてから 60 分を過ぎた通知は送らない。Web Push の配信の側にも同じ時間で捨てさせる
export const NOTICE_TTL_MS = 3_600_000;

// 届いたか分からない失敗でも送り直す（同じ通知が 2 度届いても、届かないよりよい）。試しは人が画面で待つので、API の関数の期限に収める
const repeatable = (message: Message): boolean => message.kind !== "test";

// 宛先の誤りでない失敗を分ける。一時の失敗のうち、届いていないと言い切れるのは 429 だけ
const undelivered = ({ status, class: result }: OutboundResult): SendResult => (result === "rejected" || status === 429 ? "unreachable" : "unknown");

export function createSender(deps: SenderDeps): Sender {
  const push = async (to: DestinationRow, message: Message, language: Language): Promise<SendResult> => {
    if (deps.vapid === null) return "unreachable";
    const { endpoint, p256dh, auth } = JSON.parse(await deps.secret(to.secret_name)) as { endpoint: string; p256dh: string; auth: string };
    const { headers, body } = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify({ body: PUSH_TEXT[language], url: message.url, tag: message.tag }), {
      TTL: NOTICE_TTL_MS / 1000,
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
    const answer = await callHttp(
      { method: "post", url: webhook_url, body: { text: `${SLACK_TEXT[language][message.kind]}\n${message.url}` }, idempotent: repeatable(message), peer: "slack" },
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
      return await (to.kind === "web_push" ? push : slack)(to, message, language);
    } catch (error) {
      // 1 つの通知先の失敗で、ほかの通知先を止めない
      deps.outbound.log.error("通知先へ送れない", { kind: to.kind, error: error instanceof Error ? error.name : "unknown" });
      return "unreachable";
    }
  };
}

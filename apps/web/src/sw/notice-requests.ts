import { MFA_REQUEST_NOTICE } from "@nd-factory/contracts/rows/notices";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { useEffect, useRef } from "react";
import { rememberNoticePresses } from "../offline/front-failures.ts";
import { closeNotices } from "./close-notices.ts";
import { type NoticeReply, noticeRequest, type NoticeTab } from "./notice-messages.ts";

// Service Worker の頼みに、開いているページが応える（docs/nd-factory/detail/web-data.md の「通知と一覧」）。
// 通知が届いたら一覧を読み直し、行が出たら返事をする。通知が押されたら、フロントの中の移動で開く

const TAB_KEY = "nd.notice-tab";

/** このタブの印。読み込み直してページの ID が替わっても、同じ値を返す */
function tabMark(): string {
  const mark = window.sessionStorage.getItem(TAB_KEY) ?? newIdempotencyKey(createClock());
  window.sessionStorage.setItem(TAB_KEY, mark);
  return mark;
}

type NoticePage = {
  /** 一覧に出ている依頼の ID。読めていなければ空 */
  listed: ReadonlySet<string>;
  /** 待っている依頼の一覧を、ページが見えていなくても 1 回読み直す */
  reload: () => void;
  /** 依頼がもう答えを待っていないか。読めなければ偽 */
  isClosed: (approvalId: string) => Promise<boolean>;
  /** 押した通知の指すページを開く */
  open: (to: string) => void | Promise<void>;
  /** 確かめの依頼が届いた */
  phoneAsked: () => void;
};

/** 頼みを受けるのは、開いている間ずっとである。返事は、行を描き終えた後に返す */
export function useNoticeRequests(page: NoticePage): void {
  const now = useRef(page);
  const waiting = useRef(new Map<string, MessagePort>());
  const { listed } = page;
  useEffect(() => {
    now.current = page;
  });
  useEffect(() => {
    for (const [tag, port] of waiting.current) {
      if (!listed.has(tag)) continue;
      waiting.current.delete(tag);
      port.postMessage("listed" satisfies NoticeReply);
    }
  }, [listed]);
  useEffect(() => {
    const container = (navigator as Partial<Navigator>).serviceWorker;
    if (container === undefined) return;
    const onMessage = ({ data, ports: [port] }: MessageEvent) => {
      const request = noticeRequest.safeParse(data);
      if (!request.success) return;
      if (request.data.type === "notice-open") {
        const url = new URL(request.data.url, window.location.origin);
        if (url.origin === window.location.origin) void now.current.open(`${url.pathname}${url.search}`);
        return;
      }
      if (request.data.type === "notice-presses") return rememberNoticePresses(request.data.presses);
      const { tag } = request.data;
      if (tag === MFA_REQUEST_NOTICE.tag) return now.current.phoneAsked();
      if (port === undefined) return;
      if (now.current.listed.has(tag)) return port.postMessage("listed" satisfies NoticeReply);
      waiting.current.set(tag, port);
      now.current.reload();
      // 送った後に答えられた依頼は、待っても行が出ない。索引の遅れで一覧に無いだけの依頼と取り違えないよう、依頼を直に読んで決める
      void now.current.isClosed(tag).then(
        (closed) => {
          if (!closed) return;
          waiting.current.delete(tag);
          port.postMessage("closed" satisfies NoticeReply);
          // 返事が上限に間に合わず、もう出ていた通知を閉じる
          void closeNotices(tag);
        },
        () => {},
      );
    };
    container.addEventListener("message", onMessage);
    const tell = () => void container.ready.then(({ active }) => active?.postMessage({ type: "notice-tab", tab: tabMark() } satisfies NoticeTab));
    // 通知を押しても前に出なかったページへ、人が自分で戻ったときにも、その依頼を受け取る
    const onVisible = () => {
      if (document.visibilityState === "visible") tell();
    };
    tell();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      container.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
}

import { idOf } from "@nd-factory/contracts/ids";
import { useEffect, useRef } from "react";
import { useLocation } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useWriter } from "./use-writer.ts";

const NOTICE_ID = idOf("ntc");

// 通知から開いた画面（URL の ?notice=<通知の ID>）を、開いたときに 1 回だけ既読にする
export function useNoticeRead(client: RouteClient<"R6"> | RouteClient<"R16"> | RouteClient<"R17">, io: ScreenIo): void {
  const { pathname, search } = useLocation();
  const writer = useWriter(client as RouteClient<"R6">, io, { returnTo: `${pathname}${search}` });
  const noticeId = new URLSearchParams(search).get("notice");
  const marked = useRef<string | null>(null);
  useEffect(() => {
    if (noticeId === null || marked.current === noticeId || !NOTICE_ID.safeParse(noticeId).success) return;
    marked.current = noticeId;
    void writer.submit("notices.mark_read", undefined, { ids: { notice_id: noticeId } });
  }, [writer, noticeId]);
}

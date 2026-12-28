import { useMemo, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { createClock } from "@nd-factory/core/clock";
import type { RouteId } from "../routes/route-table.ts";
import type { SessionFeed } from "../screens/local/session-feed.ts";
import { approvalIdOf } from "../screens/frame/bell-items.ts";
import { classifyRead } from "../screens/shared/reply-verdict.ts";
import { PANELS_MEDIA, routedKindOf, TAB_ROUTES } from "../ui/panels.ts";
import { Button } from "../ui/button.tsx";
import { writingHere } from "../ui/draft.ts";
import type { SystemMessages } from "../ui/system-messages.ts";
import { useNoticeRequests } from "../sw/notice-requests.ts";
import { routeClientOf } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";

// 今のページの書きかけの入力が、ほかのページへ移ると消えるか。会話と答えの欄の書きかけはタブに残り、
// パネルの配置では設定・ヘルプ・文書のパネルも描き続けるので、消えない
const KEPT_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R6", "R16", "R17"]);

const losesDraft = (route: RouteId): boolean => writingHere() && !KEPT_ROUTES.has(route) && !(window.matchMedia(PANELS_MEDIA).matches && (routedKindOf(route) !== null || TAB_ROUTES.has(route)));

const NOTICE_SCOPE = "notice-open";

type NoticePageInput = { deps: AppDeps; state: ReadyState; feed: SessionFeed; route: RouteId | undefined; go: (to: string) => void; messages: SystemMessages };

// 届いた通知の依頼を一覧に出し、押した通知の依頼を開く（web-data.md の「通知と一覧」）
export function useNoticePage({ deps, state, feed, route, go, messages }: NoticePageInput): void {
  const { t } = useI18n();
  const [client] = useState(() => routeClientOf("R16", deps.sender(state.api)));
  const { bell } = feed;
  const listed = useMemo(() => new Set((bell ?? []).flatMap(({ about }) => (about.type === "approval" ? [about.approvalId] : []))), [bell]);
  useNoticeRequests({
    listed,
    reload: feed.reloadApprovals,
    async isClosed(approvalId) {
      const read = classifyRead(await client.call("approvals.get", [{ approval_id: approvalId as never }]), "get");
      const [first] = read.kind === "rows" ? (read.results as readonly { item?: { state?: string } }[]) : [];
      return first?.item?.state === "answered" || first?.item?.state === "canceled";
    },
    open(to) {
      if (route === undefined || !losesDraft(route)) return go(to);
      const leave = () => {
        messages.sync([NOTICE_SCOPE], []);
        go(to);
      };
      // 印を毎回変え、閉じた後に同じ通知を押しても、また出す
      const mark = `${to} ${(deps.clock ?? createClock()).epochMs()}`;
      const approvalId = approvalIdOf(new URLSearchParams(to.split("?")[1]).get("item") ?? "");
      const record = { title: { key: "systemMessages.noticeKept.title" }, lines: [{ key: "systemMessages.noticeKept.text" }], targets: approvalId === null ? [] : [{ approval_id: approvalId }] } as const;
      messages.sync([NOTICE_SCOPE], [{ scope: NOTICE_SCOPE, kind: "kept", mark, style: "action", title: t(record.title.key), text: t("systemMessages.noticeKept.text"), record, detail: <Button onClick={leave}>{t("systemMessages.noticeKept.go")}</Button> }]);
    },
  });
}

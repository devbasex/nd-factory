import { useEffect, useMemo, useRef, useState } from "react";
import { MFA_REQUEST_NOTICE } from "@nd-factory/contracts/rows/notices";
import { useI18n } from "../i18n/context.ts";
import { createClock } from "@nd-factory/core/clock";
import type { RouteId } from "../routes/route-table.ts";
import type { SessionFeed } from "../screens/local/session-feed.ts";
import { sessionOfPlace } from "../screens/local/session-place.ts";
import { panelOfGate } from "../screens/local/side-panel.tsx";
import { approvalIdOf } from "../screens/frame/bell-items.ts";
import type { PhoneAsk } from "../screens/shared/phone-check-state.ts";
import { classifyRead } from "../screens/shared/reply-verdict.ts";
import { PANELS_MEDIA, routedKindOf, TAB_ROUTES } from "../ui/panels.ts";
import { Button } from "../ui/button.tsx";
import { writingHere } from "../ui/draft.ts";
import type { SystemMessages } from "../ui/system-messages.ts";
import { useNoticeRequests } from "../sw/notice-requests.ts";
import { type ListRow, routeClientOf } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";

// 今のページの書きかけの入力が、ほかのページへ移ると消えるか。会話と答えの欄の書きかけはタブに残り、
// パネルの配置では設定・ヘルプ・文書のパネルも描き続けるので、消えない
const KEPT_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R6", "R16", "R17"]);

const losesDraft = (route: RouteId): boolean => writingHere() && !KEPT_ROUTES.has(route) && !(window.matchMedia(PANELS_MEDIA).matches && (routedKindOf(route) !== null || TAB_ROUTES.has(route)));

const NOTICE_SCOPE = "notice-open";

type NoticePageInput = { deps: AppDeps; state: ReadyState; feed: SessionFeed; route: RouteId | undefined; go: (to: string) => void; messages: SystemMessages; askPhone: (ask: PhoneAsk) => void };

type Asked = Pick<ListRow<"approvals.list">, "gate" | "place"> & { state?: string };

const askedIdOf = (to: string): string | null => approvalIdOf(new URLSearchParams(to.split("?")[1]).get("item") ?? "");

/** 依頼の出たセッションの会話を、依頼の詳細と一緒に開く URL。通知を既読にする値（notice と via）は残す。会話が一覧に無ければ null */
function besideTalk(to: string, approvalId: string, { gate, place }: Asked, rows: SessionFeed["rows"]): string | null {
  const session = place === null ? null : sessionOfPlace(place, rows);
  if (session === null) return null;
  const params = new URLSearchParams(to.split("?")[1]);
  params.delete("item");
  params.set("panel", panelOfGate(gate));
  params.set("id", approvalId);
  return `${session}?${params}`;
}

// 届いた通知の依頼を一覧に出し、押した通知の依頼を開く（web-data.md の「通知と一覧」）
export function useNoticePage({ deps, state, feed, route, go, messages, askPhone }: NoticePageInput): void {
  const { t } = useI18n();
  const [client] = useState(() => routeClientOf("R16", deps.sender(state.api)));
  const { bell } = feed;
  const listed = useMemo(() => new Set((bell ?? []).flatMap(({ about }) => (about.type === "approval" ? [about.approvalId] : []))), [bell]);
  const readAsked = async (approvalId: string): Promise<Asked | undefined> => {
    const read = classifyRead(await client.call("approvals.get", [{ approval_id: approvalId as never }]), "get");
    return read.kind === "rows" ? (read.results as readonly { item?: Asked }[])[0]?.item : undefined;
  };
  // 依頼を読む間に、開いているページと書きかけが変わりうるので、移るときは今の値で決める
  const now = useRef({ feed, route, go });
  useEffect(() => {
    now.current = { feed, route, go };
  });
  const presses = useRef(0);
  const move = (to: string, approvalId: string | null) => {
    const { route: shown } = now.current;
    const leave = () => {
      messages.sync([NOTICE_SCOPE], []);
      now.current.go(to);
    };
    if (shown === undefined || !losesDraft(shown)) return leave();
    // 印を毎回変え、閉じた後に同じ通知を押しても、また出す
    const mark = `${to} ${(deps.clock ?? createClock()).epochMs()}`;
    const record = { title: { key: "systemMessages.noticeKept.title" }, lines: [{ key: "systemMessages.noticeKept.text" }], targets: approvalId === null ? [] : [{ approval_id: approvalId }] } as const;
    messages.sync([NOTICE_SCOPE], [{ scope: NOTICE_SCOPE, kind: "kept", mark, style: "action", title: t(record.title.key), text: t("systemMessages.noticeKept.text"), record, detail: <Button onClick={leave}>{t("systemMessages.noticeKept.go")}</Button> }]);
  };
  useNoticeRequests({
    listed,
    reload: feed.reloadApprovals,
    async isClosed(approvalId) {
      const state = (await readAsked(approvalId))?.state;
      return state === "answered" || state === "canceled";
    },
    phoneAsked: () => askPhone({ by: "arrived" }),
    async open(to) {
      // 確かめのページは今のページの上に出すので、移らない
      if (to === MFA_REQUEST_NOTICE.path) return askPhone({ by: "pressed" });
      const press = ++presses.current;
      const approvalId = askedIdOf(to);
      if (approvalId === null) return move(to, null);
      // 答え済みか取り下げの依頼は一覧に無いので、直に読んで、出したセッションを知る
      const asked = feed.approvals?.find((row) => row.approval_id === approvalId) ?? (await readAsked(approvalId).catch(() => undefined));
      // 読む間に別の通知が押されたら、後の通知だけを開く
      if (press !== presses.current) return;
      move((asked && besideTalk(to, approvalId, asked, now.current.feed.rows)) ?? to, approvalId);
    },
  });
}

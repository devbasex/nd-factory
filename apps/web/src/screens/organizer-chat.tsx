import { useEffect, useMemo } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { Conversation, type OrganizerRow } from "./conversation.tsx";
import { OrganizerBadge } from "./organizers.tsx";
import { useScreenRead } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R15 オーガナイザーの会話。見出し（題・状態のバッジ・承認待ちの件数・止まった理由）と、会話の流れと入力欄
// （screens.md の「オーガナイザー（一覧と会話）」）

export function OrganizerChatScreen({ client, io, self, params }: RouteScreenProps<"R15">) {
  const { t } = useI18n();
  const location = useLocation();
  const organizerId = params["organizerId"] ?? "";
  const projectId = params["projectId"];
  const returnTo = `${location.pathname}${location.search}`;
  const spec = useMemo(
    () => ({
      reads: [{ op: "organizers.get" as const, item: { organizer_id: organizerId } }] as const,
      snapshot: { kind: "organizers" as const, targetId: organizerId },
      ...(projectId === undefined ? {} : { projectId }),
      offline: "readable" as const,
      returnTo,
      select: (parts: Readonly<Record<string, unknown>>) => (parts["organizers.get"] ?? null) as OrganizerRow | null,
    }),
    [organizerId, projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const organizer = read.kind === "rows" ? read.value : read.kind === "offline" ? read.value : null;
  const openedId = organizer?.organizer_id ?? null;
  const openedProject = organizer?.project_id ?? null;
  const device = io.device;
  // 開いた会話を端末のキャッシュに置き、次に R2 を開いたときにこの会話を出す（screens.md の R2）
  useEffect(() => {
    if (openedId === null || openedProject === null || device === null) return;
    void device.remember("last-conversation", { organizer_id: openedId, project_id: openedProject });
  }, [device, openedId, openedProject]);

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (organizer === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      <div data-state="rows">
        <p className="nd-chat-head">
          <OrganizerBadge organizer={organizer} />
          {organizer.state === "stopped" && organizer.stop_reason !== null ? (
            <span className="nd-note">{t(reasonKey(organizer.stop_reason))}</span>
          ) : null}
          {organizer.waiting_count > 0 ? (
            <Link to={generatePath(routePath("R16"))}>{t("screens.organizerChat.items.waiting", { count: organizer.waiting_count })}</Link>
          ) : null}
        </p>
        <Conversation key={organizer.organizer_id} route="R15" client={client} io={io} self={self} organizer={organizer} returnTo={returnTo} />
      </div>
    );
  }
  return (
    <>
      <TopBar title={t("routes.organizerChat.title")} description={organizer?.title} />
      <p className="nd-back">
        {/* スマートフォンの幅の R2 は最後に開いた会話を出すので、戻るときは一覧を出すと指定する */}
        <Link to={routePath("R2")} state={{ showList: true }}>
          {t("common.back")}
        </Link>
      </p>
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {body}
    </>
  );
}

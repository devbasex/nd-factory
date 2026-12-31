import { useContext, useRef } from "react";
import { Navigate } from "react-router";
import type { RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { Loading } from "../ui/loading.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { sessionOfPlace } from "./local/session-place.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { panelOfGate } from "./local/side-panel.tsx";
import { ApprovalBody, useApproval } from "./shared/approval-answer.tsx";
import { SessionHaltNote } from "./shared/session-halt.tsx";
import { approvalKey } from "./frame/bell-items.ts";
import { useDropMark } from "./shared/detail-marks.ts";
import { useNoticeRead } from "./shared/notice-read.ts";
import { usePlace } from "./shared/place.tsx";

// R6 承認の詳細。承認資料を読み、承認するか却下するかを確定する。起票の依頼は送信先と中身を出し、起票するかを決める
// （web-screens.md の「承認の流れ」）。マシンの持ち主が開き、会話が残っていれば、会話の横のパネル（R17）へ移す

export function ApprovalDetailScreen({ client, io, frame, params }: RouteScreenProps<"R6">) {
  const { t } = useI18n();
  const location = usePlace();
  const returnTo = `${location.pathname}${location.search}`;
  useNoticeRead(client, io);
  const feed = useContext(SessionFeedContext);
  const open = useApproval({ client, io, approvalId: params["approvalId"] ?? "", projectId: params["projectId"] ?? "", returnTo });
  const { approval } = open;
  useDropMark(approvalKey(params["approvalId"] ?? ""));
  // ここで読み始めたら、後から会話が見つかっても移さない。書いている途中の理由を消すためである
  const stays = useRef(false);
  let moving = false;
  if (approval !== null && !stays.current) {
    const place = io.online() ? approval.place : null;
    const session = place === null ? null : sessionOfPlace(place, feed.rows);
    if (session !== null) {
      const notice = new URLSearchParams(location.search).get("notice");
      return <Navigate replace to={`${session}?${new URLSearchParams({ panel: panelOfGate(approval.gate), id: approval.approval_id, ...(notice === null ? {} : { notice }) })}`} />;
    }
    moving = place !== null && feed.kind === "loading";
    stays.current = !moving;
  }
  return (
    <>
      <TopBar title={t("routes.approvalDetail.title")} />
      {moving ? <Loading /> : <ApprovalBody open={open} io={io} frame={frame} session={<SessionHaltNote client={client} io={io} place={approval?.place ?? null} returnTo={returnTo} />} />}
    </>
  );
}

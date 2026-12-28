import { newIdempotencyKey } from "@nd-factory/core/ids";
import { useContext, useMemo, useRef, useState } from "react";
import { Link, Outlet, useLocation } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { NewSessionDialog, NewSessionWriterContext } from "../screens/local/new-session-dialog.tsx";
import { keptDrafts } from "../screens/local/kept-draft.ts";
import { SessionFeedContext } from "../screens/local/session-feed.ts";
import { sessionPath } from "../screens/local/session-nav.tsx";
import { REPORT_DRAFT, ReportDialog, type ReportSnapshot, useTargetName } from "../screens/report/report-dialog.tsx";
import type { ReportTarget } from "../screens/report/report-sessions.ts";
import { readToldSession, rememberToldSession } from "../screens/report/told-session.ts";
import { useSettingsAction } from "../screens/shared/settings-action.ts";
import { WriteDialogs, WriteNotes } from "../screens/shared/settings-parts.tsx";
import { ReportProblemContext } from "../ui/report-problem.ts";
import { messageId, SystemMessagesContext } from "../ui/system-messages.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { FeatureFlagsContext } from "./feature-flags.ts";
import { FrameSourceContext } from "./frame-data.ts";
import { frontStateOf, pageOf } from "./front-state.ts";
import { routeClientOf } from "./operations.ts";
import { selfIdOf } from "./route-screen.tsx";
import { useScreenIo } from "./screen-io.ts";
import { FRAMELESS } from "./screen.tsx";
import { useOnline } from "./use-online.ts";

// 「問題を伝える」（docs/nd-factory/problem-report.md）の入口を配り、ダイアログを開く。ページを描けなくても残るよう、全ルートの外側に 1 つだけ置く

/** 書きかけの置き場での、会話の鍵の代わり */
const DRAFT_PLACE = "problem-report";
const SENT = { scope: "problem-report", kind: "sent" } as const;

export function ProblemReport({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const i18n = useI18n();
  const { t, now } = i18n;
  const { pathname } = useLocation();
  const feed = useContext(SessionFeedContext);
  const source = useContext(FrameSourceContext);
  const messages = useContext(SystemMessagesContext);
  const online = useOnline(deps.connectivity);
  const io = useScreenIo(deps, state);
  const targetName = useTargetName();
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const [startClient] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const writer = useMemo(() => ({ client: startClient, io }), [startClient, io]);
  const self = selfIdOf(state);
  const kept = useMemo(() => keptDrafts(window.sessionStorage, self, DRAFT_PLACE), [self]);
  const [snapshot, setSnapshot] = useState<ReportSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [anew, setAnew] = useState(false);
  // 送っている間にページを移っても送信を止めないよう、開いた時点のページのまま変えない
  const [returnTo, setReturnTo] = useState("/");
  // 送信はダイアログを閉じても続くので、結果を受ける口はダイアログの外に置く。理由を問わず、書いた文は残っていると伝える
  const action = useSettingsAction(client, io, { returnTo, failed: "report.failed", rejectedKey: () => "report.failed" });
  const last = useRef<{ target: ReportTarget; message: string } | null>(null);

  const isOn = useContext(FeatureFlagsContext).get("problem_report") === true && !FRAMELESS.has(pageOf(pathname).route?.id);
  const open = useMemo(
    () =>
      isOn
        ? () => {
            setReturnTo(pathname);
            setSnapshot({ params: pageOf(pathname).params, state: frontStateOf({ pathname, machines: feed.machines, messages: messages.known(), t, now: now() }) });
          }
        : null,
    [isOn, pathname, feed.machines, messages, t, now],
  );

  const onSent = () => {
    const sent = last.current;
    if (sent === null) return;
    const { row } = sent.target.session;
    action.setNote(null);
    kept.write(REPORT_DRAFT, null);
    rememberToldSession(window.localStorage, sent.target.key);
    setSnapshot(null);
    messages.sync(
      [SENT.scope],
      [
        {
          ...SENT,
          mark: newIdempotencyKey(io.clock),
          style: "notice",
          title: t("report.sent", { name: targetName(sent.target) }),
          text: t("report.sentNote"),
          record: { title: { key: "report.sentRecord" }, lines: [{ key: "report.sentNote" }], targets: [{ machine_id: row.machine_id, session_id: row.container_id }] },
          detail: (
            <Link to={sessionPath(row)} onClick={() => messages.close(messageId(SENT))}>
              {t("report.openTalk")}
            </Link>
          ),
        },
      ],
    );
  };
  const send = (run: typeof action.run) => {
    const sending = last.current;
    if (sending === null) return;
    const { machine_id, container_id, session_id } = sending.target.session.row;
    run("local_inputs.create", { question_id: null, answers: [sending.message], feature: "problem_report" }, { ids: { machine_id, container_id, session_id } }, "local.message.sent", onSent);
  };

  return (
    <ReportProblemContext value={open}>
      <Outlet />
      {snapshot === null ? null : (
        <ReportDialog
          snapshot={snapshot}
          feed={feed}
          online={online}
          busy={action.busy}
          kept={kept}
          told={readToldSession(window.localStorage)}
          notes={<WriteNotes action={{ ...action, recheck: () => action.recheckAs("local.message.sent", onSent) }} online={online} onAnew={() => setAnew(true)} />}
          onSend={(target, message) => {
            last.current = { target, message };
            send(action.run);
          }}
          onStart={() => {
            setSnapshot(null);
            setStarting(true);
          }}
          onClose={() => {
            setSnapshot(null);
            if (action.left === null) action.setNote(null);
          }}
        />
      )}
      <WriteDialogs action={action} anew={anew} onAnew={() => send(action.runAnew)} onClose={() => setAnew(false)} />
      <NewSessionWriterContext value={writer}>
        <NewSessionDialog open={starting} onClose={() => setStarting(false)} feed={feed} teamId={null} owned={(source.teams ?? []).filter((team) => team.my_role === "owner")} />
      </NewSessionWriterContext>
    </ReportProblemContext>
  );
}

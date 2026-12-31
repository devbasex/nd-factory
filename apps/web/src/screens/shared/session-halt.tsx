import { useContext, useId } from "react";
import { useNavigate } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge, type StatusBadgeProps } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { refusalOf } from "../local/message-delay.ts";
import { preparingPath } from "../local/new-session-dialog.tsx";
import { MachineFix } from "../local/machine-fix.tsx";
import { controlBlock, controlMachineBlock } from "../local/session-control.tsx";
import { type SessionFeed, SessionFeedContext } from "../local/session-feed.ts";
import { containerOfRow, failedStateOf, SESSION_CONTAINER } from "../local/session-list.ts";
import { useResume } from "../local/session-secrets.tsx";
import { useSettingsAction } from "./settings-action.ts";
import { ActionNotes, AskDialog } from "./settings-parts.tsx";

// 依頼を出したセッションが動いていないことと、続ける手段（docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」。#3677）。
// 枠がもう読んでいる PC とセッションの一覧だけで決め、依頼ごとには何も読まない。一覧の行と詳細が同じものを使う

type ContainerRow = ListRow<"session_containers.list">;
/** 依頼を出したセッションの置き場。PC を登録した本人にだけ返るので、ほかの人の依頼では null */
export type AskedFrom = { readonly machine_id: string; readonly container_id: string } | null;

/** 依頼を出したセッション。name は会話の行から読めた名前で、答えを渡せる会話が無ければ null */
export type AskedSession = { readonly place: AskedFrom; readonly name: string | null };

/** 動いていないわけ。unknown は、今の状態を確かめられない（checkedAt は PC から最後に知らせが届いた時刻） */
type SessionHalt =
  | { readonly kind: "stopped" | "paused"; readonly container: ContainerRow }
  | { readonly kind: "disconnected" }
  | { readonly kind: "unknown"; readonly checkedAt: string | null };

type HaltFeed = Pick<SessionFeed, "kind" | "machines" | "containers" | "facts" | "failedAt">;

/** コンテナの行から読める、止まり方。動いているか、始める・止める・再開する途中なら null */
function haltOfContainer(container: ContainerRow, checkedAt: string | null): SessionHalt | null {
  // 止めるのに失敗したセッションは、動いたままのことがある
  if (failedStateOf(container) === "stopFailed") return { kind: "unknown", checkedAt };
  if (container.state === "stopped" || container.state === "failed") return { kind: "stopped", container };
  return container.state === "paused" ? { kind: "paused", container } : null;
}

/** 依頼を出したセッションの止まり方。動いているか、まだ読んでいる間は null */
function sessionHaltOf(place: AskedFrom, feed: HaltFeed, online: boolean): SessionHalt | null {
  if (place === null || feed.kind === "loading") return null;
  const machine = feed.machines.find((m) => m.machine_id === place.machine_id);
  const checkedAt = machine?.last_heartbeat_at ?? null;
  if (!online || feed.failedAt !== null || feed.kind !== "ready") return { kind: "unknown", checkedAt };
  // 端末の写しを先に出して、今の値を読んでいる間は、何も言わない
  if (feed.facts === null) return null;
  const container = containerOfRow(place, feed.containers);
  // 開発コンテナの会話には、セッションのコンテナの行が無い
  if (machine === undefined || (container === null && SESSION_CONTAINER.test(place.container_id))) return { kind: "unknown", checkedAt };
  const halt = container === null ? null : haltOfContainer(container, checkedAt);
  // 停止中と一時停止中は、PC がつながっても再開するまで続かないので、つながりより先に見る
  if (halt !== null && halt.kind !== "unknown") return halt;
  return machine.state === "online" ? halt : { kind: "disconnected" };
}

/** 依頼を出したセッションの止まり方を、枠の一覧から読む */
const useSessionHalt = (place: AskedFrom, io: ScreenIo): SessionHalt | null => sessionHaltOf(place, useContext(SessionFeedContext), io.online());

/** 確定した答えを、まだ渡せないわけ。resuming は自動で再開して渡し、refused は自動の再開が断られた（reason は断った理由。分からなければ null） */
export type AnswerHold = { readonly by: "paused" | "stopped" | "disconnected" | "resuming" } | { readonly by: "refused"; readonly reason: MessageKey | null };

/** 確定した答えを待たせているわけ。渡せるか、今の状態を確かめられなければ null */
export function useAnswerHold(place: AskedFrom, io: ScreenIo): AnswerHold | null {
  const { containers } = useContext(SessionFeedContext);
  const halt = useSessionHalt(place, io);
  if (halt?.kind === "unknown") return null;
  const container = place === null ? null : containerOfRow(place, containers);
  if (halt?.kind !== "paused" && (container?.resume_wanted === true || container?.state === "resuming")) return { by: "resuming" };
  if (halt?.kind === "stopped" && halt.container.problem?.code === "resume_refused") return { by: "refused", reason: refusalOf(halt.container) };
  return halt === null ? null : { by: halt.kind };
}

const BADGES: Record<SessionHalt["kind"], StatusBadgeProps> = {
  stopped: { tone: "stopped", labelKey: "screens.approvals.session.stopped" },
  paused: { tone: "stopped", labelKey: "screens.approvals.session.paused" },
  disconnected: { tone: "stopped", labelKey: "screens.approvals.session.disconnected" },
  unknown: { tone: "pending", labelKey: "screens.approvals.session.unknown" },
};
const NEXT_KEYS = {
  stopped: "screens.approvals.session.resumeNext",
  paused: "screens.approvals.session.resumeNext",
  disconnected: "screens.approvals.session.connectNext",
} as const satisfies Record<Exclude<SessionHalt["kind"], "unknown">, MessageKey>;

type HaltRoute = "R6" | "R16" | "R17";
type HaltProps<R extends HaltRoute> = {
  client: RouteClient<R>;
  io: ScreenIo;
  place: AskedFrom;
  /** 送れなかったときに、サインインの後に戻る所 */
  returnTo: string;
};

/** 依頼を出したセッションの状態と、続ける手段。動いている間は何も出さない */
export function SessionHaltNote<R extends HaltRoute>({ client, io, place, returnTo }: HaltProps<R>) {
  const { t } = useI18n();
  const halt = useSessionHalt(place, io);
  if (halt === null) return null;
  return (
    <div className="nd-note" data-session-halt={halt.kind}>
      <StatusBadge {...BADGES[halt.kind]} />{" "}
      {halt.kind !== "unknown" ? (
        t(NEXT_KEYS[halt.kind])
      ) : halt.checkedAt === null ? null : (
        <>
          {t("screens.approvals.session.checkedAt")} <TimeText iso={halt.checkedAt} mode="absolute" />
        </>
      )}
      {halt.kind === "stopped" || halt.kind === "paused" ? <ResumeAsked client={client} io={io} container={halt.container} returnTo={returnTo} /> : null}
    </div>
  );
}

/** 1 枚のカードにまとめた依頼を出したセッションごとの状態と、続ける手段。セッションが 1 つなら、名前を添えずに出す。どれも動いている間は何も出さない（#3803） */
export function SessionHaltNotes<R extends HaltRoute>({ sessions, ...rest }: Omit<HaltProps<R>, "place"> & { sessions: readonly AskedSession[] }) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const online = rest.io.online();
  // 同じセッションが同じ承認を 2 件出していても、1 つと数える
  const asked = [...new Map(sessions.flatMap(({ place, name }) => (place === null ? [] : [[JSON.stringify([place.machine_id, place.container_id]), { place, name }] as const])))];
  if (asked.length <= 1) return <SessionHaltNote {...rest} place={asked[0]?.[1].place ?? null} />;
  const halted = asked.flatMap(([key, { place, name }]) => {
    const halt = sessionHaltOf(place, feed, online);
    return halt === null ? [] : [{ key, place, kind: halt.kind, name: containerOfRow(place, feed.containers)?.name ?? name ?? place.container_id }];
  });
  if (halted.length === 0) return null;
  // 状態を確かめられないセッションは、止まっていると決めつけず、数に入れない
  const count = halted.filter(({ kind }) => kind !== "unknown").length;
  return (
    <div className="nd-halted-sessions">
      {count === 0 ? null : (
        <p className="nd-note" data-part="halted-count">
          {t("screens.approvals.session.haltedCount", { count })}
        </p>
      )}
      <ul>
        {halted.map(({ key, place, name }) => (
          <li key={key} aria-label={name}>
            <span data-part="session-name">{name}</span>
            <SessionHaltNote {...rest} place={place} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 再開のボタン。今再開できなければ、押せない理由を添える。停止中からの再開は、準備の段階と失敗の直し方を出すページへ移る */
function ResumeAsked<R extends HaltRoute>({ client, io, container, returnTo }: Omit<HaltProps<R>, "place"> & { container: ContainerRow }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const note = useId();
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload: feed.reload });
  const ids = { machine_id: container.machine_id, session_id: container.session_id };
  const resume = useResume(client, (values) => action.run("session_containers.resume", values, { ids }, "local.start.started", () => void navigate(preparingPath(ids.machine_id, ids.session_id))));
  const kind = container.state === "paused" ? "unpause" : "resume";
  const online = io.online();
  const machine = feed.machines.find((m) => m.machine_id === ids.machine_id) ?? null;
  const teamId = feed.projects.find((p) => p.project_id === container.project_id)?.team_id ?? null;
  const block = controlBlock(kind, { online, machine, teamId });
  const machineBlock = controlMachineBlock(kind, { online, machine, teamId });
  return (
    <>
      <div className="nd-control-buttons">
        <Button
          data-control={kind}
          disabled={action.busy || resume.reading || block !== null}
          aria-describedby={block === null ? undefined : note}
          onClick={() => (kind === "unpause" ? action.run("session_containers.unpause", {}, { ids }, "local.control.unpauseSent") : resume.press(container))}
        >
          {t("local.control.resume")}
        </Button>
      </div>
      {block === null ? null : (
        <p className="nd-note" id={note}>
          {t(block)} <MachineFix block={machineBlock} machine={machine} />
        </p>
      )}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {resume.dialog}
    </>
  );
}

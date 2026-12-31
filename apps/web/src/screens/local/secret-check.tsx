import { useContext, useMemo } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, secretToolKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import type { registeredTool } from "../secret-parts.tsx";
import { usePollWhile } from "../shared/poll.ts";
import { OfflineNote, ReasonStep } from "../shared/refusal-next-step.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { type SessionFeed, SessionFeedContext } from "./session-feed.ts";
import { containerPath } from "./session-nav.tsx";

// シークレットの入力のカードの、接続の確認の相手と結果（docs/nd-factory/detail/secrets.md の「カードでの接続の確認」）。値も相手の応答も受け取らない

type Check = ListRow<"secret_checks.list">;
type Container = SessionFeed["containers"][number];

/** 確認の結果を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;

/** 確認を頼む相手。session が null なら、そのプロジェクトのセッションを始めるまで待つ */
export type CheckTarget = { readonly projectId: string; readonly session: Container | null };

/** 確認の相手を、渡すプロジェクトの動いているセッションから選ぶ。outdated は、確認できる版の PC が無い。null は、一覧をまだ読めていないか、渡すプロジェクトが無い */
export function checkTargetOf({ kind, machines, containers }: Pick<SessionFeed, "kind" | "machines" | "containers">, projectIds: readonly string[]): CheckTarget | "outdated" | null {
  const [first] = projectIds;
  if (kind !== "ready" || first === undefined) return null;
  // secret_check は、この項目ができる前に端末へ置いた写しと、前の版の API の応答には無い
  const isCapable = (machineId: string) => machines.some((machine) => machine.machine_id === machineId && machine.secret_check === true);
  const isOnline = (machineId: string) => machines.some((machine) => machine.machine_id === machineId && machine.state === "online");
  const running = containers.filter((one) => one.state === "running" && one.consultation === null && projectIds.includes(one.project_id) && isOnline(one.machine_id));
  const session = running.find((one) => isCapable(one.machine_id)) ?? null;
  if (session !== null) return { projectId: session.project_id, session };
  return running.length > 0 || !machines.some((machine) => isCapable(machine.machine_id)) ? "outdated" : { projectId: first, session: null };
}

type Shown = NonNullable<Check["result"]> | "waiting" | "checking" | "noReply";
type Next = "reenter" | "retry" | "login" | null;

/** 出すものごとの、印と文と、次にすること 1 つ */
const SHOWN: Readonly<Record<Shown, { readonly tone: Tone; readonly title: MessageKey; readonly todo: MessageKey | null; readonly next: Next }>> = {
  waiting: { tone: "pending", title: "local.secretEntry.check.waiting", todo: null, next: null },
  checking: { tone: "running", title: "local.secretEntry.check.checking", todo: null, next: null },
  noReply: { tone: "neutral", title: "local.secretEntry.check.noReply", todo: "local.secretEntry.check.noReplyTodo", next: "retry" },
  connected: { tone: "done", title: "local.secretEntry.check.connected", todo: null, next: null },
  wrong_value: { tone: "failed", title: "local.secretEntry.check.wrongValue", todo: "local.secretEntry.check.wrongValueTodo", next: "reenter" },
  expired: { tone: "failed", title: "local.secretEntry.check.expired", todo: "local.secretEntry.check.expiredTodo", next: "reenter" },
  forbidden: { tone: "failed", title: "local.secretEntry.check.forbidden", todo: "local.secretEntry.check.forbiddenTodo", next: "retry" },
  login_required: { tone: "waiting", title: "local.secretEntry.check.loginRequired", todo: "local.secretEntry.check.loginRequiredTodo", next: "login" },
  unreachable: { tone: "failed", title: "local.secretEntry.check.unreachable", todo: "local.secretEntry.check.unreachableTodo", next: "retry" },
  busy: { tone: "waiting", title: "local.secretEntry.check.busy", todo: "local.secretEntry.check.busyTodo", next: "retry" },
  unverified: { tone: "neutral", title: "local.secretEntry.check.unverified", todo: "local.secretEntry.check.unverifiedTodo", next: null },
};

function shownOf({ state, session, result }: Check, target: CheckTarget | "outdated" | null): Shown {
  if (result !== null) return result;
  if (state === "expired") return "noReply";
  const hasSession = session !== null || (target !== null && target !== "outdated" && target.session !== null);
  return hasSession ? "checking" : "waiting";
}

type Props = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  returnTo: string;
  tool: ReturnType<typeof registeredTool>;
  // 確認するシークレットと、その値を入れた時刻。値を入れ替える前の結果は出さない
  secret: { readonly secret_id: string; readonly value_updated_at: string | null };
  target: CheckTarget | "outdated" | null;
  // 確認を頼むと、渡していないシークレットを渡すことになるセッションの名前。渡さずに済むなら null
  givesTo: string | null;
  busy: boolean;
  onCheck: () => void;
  onReenter: () => void;
};

/** 確認できる版の PC が無いことと、更新へ進む一手。登録は、前の版の PC でも確認なしで通る */
export function OutdatedNote() {
  const { t } = useI18n();
  return (
    <div data-part="check-note">
      <p className="nd-note">{t("local.secretEntry.check.outdated")}</p>
      <ReasonStep reason="runtime_outdated" />
    </div>
  );
}

/** 登録した後のカードに出す、接続の確認の進みと結果 */
export function SecretCheckResult({ client, io, returnTo, tool, secret, target, givesTo, busy, onCheck, onReenter }: Props) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const spec = useMemo((): ReadSpec<"R17", Check[]> => ({ reads: [{ op: "secret_checks.list", item: {} }], offline: "unreadable", returnTo, select: (parts) => rowsOf<Check>(parts["secret_checks.list"]) }), [returnTo]);
  const read = useScreenRead(spec, client, io);
  // 新しい順に返る
  const check = valueOf(read)?.find(({ secret_id, created_at }) => secret_id === secret.secret_id && created_at >= (secret.value_updated_at ?? ""));
  usePollWhile(read.reload, check !== undefined && check.result === null && check.state !== "expired", POLL_MS, io);
  if (busy || read.kind === "loading") return null;

  const canCheck = target !== null && target !== "outdated";
  const checkButton = (labelKey: MessageKey) =>
    canCheck ? (
      <>
        {/* 渡した値は取り戻せないので、渡す相手を押す前に知らせる */}
        {givesTo === null ? null : (
          <p className="nd-note" data-part="check-note">
            {t("local.secretEntry.check.givesOnCheck", { session: givesTo })}
          </p>
        )}
        <Button needsConnection={!io.online()} onClick={onCheck}>
          {t(labelKey)}
        </Button>
      </>
    ) : null;
  if (check === undefined) return target === "outdated" ? <OutdatedNote /> : checkButton("local.secretEntry.check.start");

  const shown = shownOf(check, target);
  const { tone, title, todo, next } = SHOWN[shown];
  const place = check.session;
  const session = place === null ? undefined : feed.containers.find((one) => one.machine_id === place.machine_id && one.session_id === place.session_id);
  return (
    <div data-part="secret-check" data-result={shown}>
      <p role="status">
        <StatusBadge tone={tone} labelKey={title} />
      </p>
      {shown === "waiting" || shown === "checking" ? <OfflineNote {...(place === null ? {} : { machineId: place.machine_id })} /> : null}
      {todo === null ? null : <p>{t(todo)}</p>}
      {shown === "forbidden" && tool !== null ? <p className="nd-note">{t(secretToolKey(tool.id, "scope"))}</p> : null}
      {next === "reenter" ? (
        <Button variant="primary" needsConnection={!io.online()} onClick={onReenter}>
          {t("local.secretEntry.check.reenter")}
        </Button>
      ) : null}
      {next === "login" && session !== undefined ? (
        <p>
          <Link to={containerPath(feed, session)}>{t("local.secretEntry.check.openToLogin")}</Link>
        </p>
      ) : null}
      {/* ログインはセッションの中で済むので、済んだ後に確かめ直す口を残す */}
      {next === "retry" || next === "login" ? checkButton("local.secretEntry.check.again") : null}
    </div>
  );
}

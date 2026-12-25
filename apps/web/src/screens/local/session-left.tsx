import { useEffect, useId, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatBytes } from "../../i18n/format.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import type { CarryList } from "./editor-files-link.ts";
import { BLOCK_KEYS, machineBlock } from "./new-session.ts";
import type { SessionFeed } from "./session-feed.ts";
import { UnsavedCounts } from "./unsaved-counts.tsx";

// 別の PC で再開した後の、元の PC に残る分（docs/nd-factory/session-move.md の「元の PC に残る分」）。大きさを添えて削除を出し、確認のダイアログに引き継がなかったものを出す。
// 所有PC のページ（R19）と、移した後の会話の知らせ（session-move-view.tsx）が使う

type ContainerRow = ListRow<"session_containers.list">;
type Unsaved = NonNullable<ContainerRow["unsaved"]>;
type Feed = Pick<SessionFeed, "machines" | "containers" | "reload">;

const machineName = (feed: Pick<SessionFeed, "machines">, machineId: string): string => feed.machines.find((m) => m.machine_id === machineId)?.name ?? machineId;

/** 引き継がなかったものの名前・大きさ・理由 */
export function OmittedList({ omitted, label }: { omitted: CarryList["omitted"]; label: string }) {
  const { t, locale } = useI18n();
  return (
    <ul className="nd-move-omitted" aria-label={label} tabIndex={0}>
      {omitted.map(({ path, bytes, reason }) => (
        <li key={path} data-reason={reason}>
          <span>{path}</span> <span>{formatBytes(bytes, locale)}</span> <span className="nd-note">{t(`local.move.arrived.reason.${reason}`)}</span>
        </li>
      ))}
    </ul>
  );
}

// 残る分の大きさと、引き継がなかったものの一覧を、元の PC から中継で受け取る。名前は、このページの中だけに置く。isReady の間だけつなぐ
function useLeftList(client: RouteClient<"R17">, { machine_id, session_id }: ContainerRow, isReady: boolean) {
  const [list, setList] = useState<CarryList | null>(null);
  const [reading, setReading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!isReady) return;
    let stale = false;
    setReading(true);
    void import("./session-move-omitted.ts")
      .then(({ readOmitted }) => readOmitted(client, { machine_id, session_id }))
      .catch(() => null)
      .then((read) => {
        if (stale) return;
        setReading(false);
        setList(read);
      });
    return () => {
      stale = true;
      setReading(false);
    };
  }, [client, machine_id, session_id, isReady, attempt]);
  const retry = () => {
    if (!isReady) return;
    // 次の effect を待たずに受け取り中にする。待つと、受け取れなかった知らせと「もう一度」が一瞬出てから消える
    setReading(true);
    setAttempt((n) => n + 1);
  };
  return { list: isReady ? list : null, reading, retry };
}

type LeftDeleteProps = {
  client: RouteClient<"R17"> | RouteClient<"R19">;
  io: ScreenIo;
  feed: Feed;
  /** 元の PC の行（carry_settled を持つ） */
  container: ContainerRow;
  returnTo: string;
};

/** 1 つの PC に残る分の、大きさと「元の PC の分を削除」。移した先が受け取り終えるまでと、名前を受け取れない間は、削除させない */
export function LeftDelete({ client: given, io, feed, container, returnTo }: LeftDeleteProps) {
  const { t, locale } = useI18n();
  const note = useId();
  // どちらのページも、中継を開く操作と削除の操作を持つ（web-routes.md の「ページ一覧」）
  const client = given as RouteClient<"R17">;
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload: feed.reload });
  // 開いたときに見せた数。送るのもこの数にする
  const [asking, setAsking] = useState<{ unsaved: Unsaved | null } | null>(null);
  // 送った数。PC が数え直して違っていれば、消さずに新しい数を知らせてくる
  const [sent, setSent] = useState<{ unsaved: Unsaved | null } | null>(null);
  const isChanged = sent !== null && container.unsaved !== null && JSON.stringify(container.unsaved) !== JSON.stringify(sent.unsaved);
  const online = io.online();
  const { machine_id, session_id, state, carry_settled, unsaved, problem } = container;
  const name = machineName(feed, machine_id);
  const machine = feed.machines.find((m) => m.machine_id === machine_id);
  const block = machine === undefined ? "offline" : machineBlock(machine, null, "unknown");
  const { list, reading, retry } = useLeftList(client, container, online && state === "moved" && carry_settled === true && block === null);
  if (state !== "moved") {
    return (
      <p role="status" className="nd-note" data-part="move-left" data-state={state}>
        {t("local.move.left.deleting", { name })}
      </p>
    );
  }
  let reason: string | null = null;
  if (carry_settled !== true) reason = t("local.move.left.waiting", { name: machineName(feed, container.moved_to ?? "") });
  else if (!online) reason = t("common.needsConnection");
  else if (block !== null) reason = t(BLOCK_KEYS[block]);
  let size: string | null = null;
  if (reading) size = t("local.move.left.measuring");
  else if (list !== null) size = list.left_bytes === undefined ? t("local.move.left.unmeasured") : formatBytes(list.left_bytes, locale);
  const confirm = () => {
    if (asking === null || list === null) return;
    setAsking(null);
    setSent(asking);
    action.run("session_containers.delete", asking.unsaved === null ? {} : { confirmed: asking.unsaved }, { ids: { machine_id, session_id } }, "local.move.left.sent");
  };
  const left = t("local.move.arrived.left", { count: list?.omitted.length ?? 0 });
  return (
    <div className="nd-move-left" data-part="move-left" data-state={state}>
      <span>{t("local.move.left.title", { name })}</span>
      <Button
        data-control="move-left-delete"
        disabled={reason !== null || action.busy}
        aria-describedby={reason === null && size === null ? undefined : note}
        onClick={() => {
          if (list === null && !reading) retry();
          setAsking({ unsaved });
        }}
      >
        {t("local.move.left.delete")}
      </Button>
      {reason === null && size === null ? null : (
        <span id={note} className="nd-note" data-part="move-left-note">
          {reason ?? size}
        </span>
      )}
      {problem === null ? null : <p role="alert">{t(reasonKey(problem.code))}</p>}
      {isChanged ? (
        <p role="alert" data-part="move-left-changed">
          {t("local.move.left.changed")}
        </p>
      ) : (
        <ActionNotes action={action} online={online} />
      )}
      {asking === null ? null : (
        <ConfirmDialog reason="lost" open danger title={t("local.move.left.confirm.title", { name })} body={t("local.move.left.confirm.body")} confirmLabel={t("local.move.left.confirm.action")} confirmDisabled={reason !== null || list === null} onConfirm={confirm} onClose={() => setAsking(null)}>
          {asking.unsaved === null ? null : (
            <p data-part="confirm-unsaved">
              {t("local.move.left.confirm.unsaved")} <UnsavedCounts unsaved={asking.unsaved} />
            </p>
          )}
          {list === null ? (
            <div role="status" data-part="move-left-names">
              <p>{t(reading ? "local.move.arrived.reading" : "local.move.left.confirm.unreachable", { name })}</p>
              {reading ? null : <Button onClick={retry}>{t("common.retry")}</Button>}
            </div>
          ) : list.omitted.length === 0 ? (
            <p>{left}</p>
          ) : (
            <>
              <p>
                <strong>{left}</strong> ・ {t("local.move.left.confirm.only")}
              </p>
              <OmittedList omitted={list.omitted} label={left} />
            </>
          )}
        </ConfirmDialog>
      )}
      <AskDialog action={action} />
    </div>
  );
}

/** 移した先のセッションを削除した結果に添える、元の PC に分が残っていることと、削除できる場所。残っていなければ出さない */
export function LeftKept({ feed, left }: { feed: Pick<SessionFeed, "machines">; left: readonly ContainerRow[] }) {
  const { t } = useI18n();
  return [...new Set(left.map((row) => row.machine_id))].map((machineId) => (
    <p key={machineId} role="status" data-part="move-left-kept">
      {t("local.move.left.kept", { name: machineName(feed, machineId) })} <Link to={machineSettingsPath(machineId, "environment")}>{t("local.move.left.open")}</Link>
    </p>
  ));
}

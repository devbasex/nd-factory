import { useEffect, useId, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatBytes } from "../../i18n/format.ts";
import { reasonKey, type Translator } from "../../i18n/translate.ts";
import type { Locale } from "../../i18n/locales.ts";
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

type LeftList = ReturnType<typeof useLeftList>;

// 残る分の大きさ。受け取っている間はそのことを出し、受け取れていなければ何も出さない
function sizeText({ list, reading }: LeftList, t: Translator, locale: Locale): string | null {
  if (reading) return t("local.move.left.measuring");
  if (list === null) return null;
  return list.left_bytes === undefined ? t("local.move.left.unmeasured") : formatBytes(list.left_bytes, locale);
}

// 引き継がなかったものの一覧。受け取れていなければ、受け取っている途中か、受け取り直すボタンを出す
function LeftNames({ left: { list, reading, retry }, name }: { left: LeftList; name: string }) {
  const { t } = useI18n();
  if (list === null) {
    return (
      <div role="status" data-part="move-left-names">
        <p>{t(reading ? "local.move.arrived.reading" : "local.move.left.confirm.unreachable", { name })}</p>
        {reading ? null : <Button onClick={retry}>{t("common.retry")}</Button>}
      </div>
    );
  }
  const count = t("local.move.arrived.left", { count: list.omitted.length });
  if (list.omitted.length === 0) return <p>{count}</p>;
  return (
    <>
      <p>
        <strong>{count}</strong> ・ {t("local.move.left.confirm.only")}
      </p>
      <OmittedList omitted={list.omitted} label={count} />
    </>
  );
}

type LeftConfirmProps = { unsaved: Unsaved | null; left: LeftList; name: string; blocked: boolean; onConfirm: () => void; onClose: () => void };

// 削除の確認。未保存の数と、引き継がなかったものを見せる。名前を受け取れない間は削除させない
function LeftConfirm({ unsaved, left, name, blocked, onConfirm, onClose }: LeftConfirmProps) {
  const { t } = useI18n();
  return (
    <ConfirmDialog reason="lost" open danger title={t("local.move.left.confirm.title", { name })} body={t("local.move.left.confirm.body")} confirmLabel={t("local.move.left.confirm.action")} confirmDisabled={blocked || left.list === null} onConfirm={onConfirm} onClose={onClose}>
      {unsaved === null ? null : (
        <p data-part="confirm-unsaved">
          {t("local.move.left.confirm.unsaved")} <UnsavedCounts unsaved={unsaved} />
        </p>
      )}
      <LeftNames left={left} name={name} />
    </ConfirmDialog>
  );
}

// 削除させず、一覧も受け取りに行かない理由。無ければ null
function blockedReason({ machine_id, moved_to, carry_settled }: ContainerRow, feed: Feed, online: boolean, t: Translator): string | null {
  if (carry_settled !== true) return t("local.move.left.waiting", { name: machineName(feed, moved_to ?? "") });
  if (!online) return t("common.needsConnection");
  const machine = feed.machines.find((m) => m.machine_id === machine_id);
  const block = machine === undefined ? "offline" : machineBlock(machine, null, "unknown");
  return block === null ? null : t(BLOCK_KEYS[block]);
}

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
  const { machine_id, session_id, state, unsaved, problem } = container;
  const name = machineName(feed, machine_id);
  const reason = blockedReason(container, feed, online, t);
  const left = useLeftList(client, container, state === "moved" && reason === null);
  if (state !== "moved") {
    return (
      <p role="status" className="nd-note" data-part="move-left" data-state={state}>
        {t("local.move.left.deleting", { name })}
      </p>
    );
  }
  const shownNote = reason ?? sizeText(left, t, locale);
  const confirm = () => {
    if (asking === null || left.list === null) return;
    setAsking(null);
    setSent(asking);
    action.run("session_containers.delete", asking.unsaved === null ? {} : { confirmed: asking.unsaved }, { ids: { machine_id, session_id } }, "local.move.left.sent");
  };
  return (
    <div className="nd-move-left" data-part="move-left" data-state={state}>
      <span>{t("local.move.left.title", { name })}</span>
      <Button
        data-control="move-left-delete"
        disabled={reason !== null || action.busy}
        aria-describedby={shownNote === null ? undefined : note}
        onClick={() => {
          if (left.list === null && !left.reading) left.retry();
          setAsking({ unsaved });
        }}
      >
        {t("local.move.left.delete")}
      </Button>
      {shownNote === null ? null : (
        <span id={note} className="nd-note" data-part="move-left-note">
          {shownNote}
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
      {asking === null ? null : <LeftConfirm unsaved={asking.unsaved} left={left} name={name} blocked={reason !== null} onConfirm={confirm} onClose={() => setAsking(null)} />}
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

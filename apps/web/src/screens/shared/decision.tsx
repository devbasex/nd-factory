import { newIdempotencyKey } from "@nd-factory/core/ids";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatElapsed } from "../../i18n/format.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import type { Together } from "../../offline/outbox.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { DetailList, type DetailListProps } from "../../ui/detail-list.tsx";
import { useDraft } from "../../ui/draft.ts";
import { PendingBadge } from "../../ui/pending-badge.tsx";
import { FieldError } from "../../ui/text-field.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { type KeptDrafts, NO_KEPT_DRAFTS } from "../local/kept-draft.ts";
import type { AnswerHold } from "./session-halt.tsx";
import { useWriter } from "./use-writer.ts";
import type { RereadRow, UnconfirmedWrite, Writer, WriteOutcome } from "./write.ts";

// 承認の詳細（R6）の、答えの確定と状態の出し方（web-screens.md の「承認の流れ」）

export type PendingEntry = { answerTag: string; deadline: string; together?: Together };

// この対象の確定待ちの 1 件。端末のデータを使えないときは無い。件が無くなったら（送ったか保留になった）読み直す。
// 後の送信が拒まれていれば、その理由を onRejected へ渡して読み直す。プロジェクトの設定も使う
export function usePendingEntry(
  device: ScreenIo["device"],
  targetId: string,
  reload: () => void,
  onRejected: (reason: string) => void,
  // 件が、断られずに端末から無くなった。取り下げたときも呼ぶ
  onGone?: () => void,
): PendingEntry | null {
  const [entry, setEntry] = useState<PendingEntry | null>(null);
  const had = useRef(false);
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    const check = () =>
      void device.pendingOf(targetId).then(
        (found) => {
          if (!alive) return;
          setEntry(found);
          const rejected = found === null ? device.takeRejection(targetId) : null;
          if (rejected !== null) onRejected(rejected);
          else if (had.current && found === null) onGone?.();
          if (rejected !== null || (had.current && found === null)) reload();
          had.current = found !== null;
        },
        () => {},
      );
    check();
    const stop = device.watch(check);
    return () => {
      alive = false;
      stop();
    };
  }, [device, targetId, reload, onRejected, onGone]);
  return entry;
}

type Device = NonNullable<ScreenIo["device"]>;

// 確定待ちの 1 件を端末から消せたら真。消せなかった件は、サーバーに届いたかが分からない
const removeEntry = (device: Device, entry: PendingEntry): Promise<boolean> =>
  device.withdraw(entry.answerTag).then(
    (result) => result === "removed",
    () => false,
  );

// まとめて押した相手の確定待ちを消せたら真。相手が後から別に押した答えは消さない
async function removeTwin(device: Device, targetId: string, togetherId: string): Promise<boolean> {
  const entry = await device.pendingOf(targetId).catch(() => null);
  return entry !== null && entry.together?.id === togetherId && (await removeEntry(device, entry));
}

// 確定待ちの 1 件を取り下げる。端末から消せた件のほかは、サーバーに届いたかが分からないので unknown を呼ぶ
export function withdrawEntry(device: Device, entry: PendingEntry, unknown: () => void): void {
  void removeEntry(device, entry).then((removed) => (removed ? undefined : unknown()));
}

type DecisionOptions = {
  client: RouteClient<"R6">;
  io: ScreenIo;
  op: Parameters<Writer<"R6">["submit"]>[0];
  // 対象の ID の項目と値（アイテムのルートの ID）
  ids: Record<string, string>;
  targetId: string;
  projectId: string;
  returnTo: string;
  reload: () => void;
  // 同じ答えを届ける、同じ承認を待つほかの依頼（same-approval.ts）
  twins?: readonly Twin[];
  // この端末の答えが確定したときと、確定待ちにした答えが、取り下げも断られもせずに端末から出ていったときに呼ぶ。保留になった答えの文は、保留の件の一覧で読める
  onConfirmed: () => void;
};
type Twin = { ids: Record<string, string>; targetId: string; version: number };

const CHANGED: MessageKey = "screens.decision.states.changed";
const NOT_WAITING: MessageKey = "screens.decision.states.notWaiting";
const TWINS_LEFT: MessageKey = "screens.decision.states.twinsLeft";
const TWINS_NOT_WITHDRAWN: MessageKey = "screens.decision.states.twinsNotWithdrawn";
const RESULT_UNKNOWN: MessageKey = "screens.decision.states.resultUnknown";

const rejectionNote = (reason: string): MessageKey =>
  reason === "version_mismatch" ? CHANGED : reason === "state_mismatch" ? NOT_WAITING : reasonKey(reason);

// 結果を確かめられない行の文言
const unconfirmedNote = (row: RereadRow): MessageKey =>
  row === "not_confirmed"
    ? "screens.decision.states.notConfirmed"
    : row === "changed"
      ? RESULT_UNKNOWN
      : row === "in_progress"
        ? "screens.decision.states.inProgress"
        : "screens.decision.states.unconfirmed";

/** 押した答え。twins は、押した時点で見えていた、同じ承認を待つほかの依頼。together は、それを取り下げのために確定待ちの件へ残す形 */
type Pressed = { values: unknown; check: Record<string, string | number>; sends: Sends; twins: readonly Twin[]; together: Together | undefined };

// 確定を押した時点の答えを、フロントの項目の名前と値で表したもの
type Sends = DetailListProps["items"];

export type Decision = {
  submit(values: unknown, check: Record<string, string | number>, sends: Sends): void;
  // 真の間は答えのボタンを押せない
  locked: boolean;
  note: MessageKey | null;
  // 結果を確かめられていない送信。あれば「確かめ直す」を出す
  left: UnconfirmedWrite | null;
  recheck(): void;
  // 残った件を置いたまま、直前に押した答えを新しいキーで送る
  startAnew(): void;
  // startAnew が送る内容。今の入力欄の値とは違うことがあるので、確認のダイアログに出す
  sends: Sends;
  pending: PendingEntry | null;
  withdraw(): void;
};

export function useDecision(o: DecisionOptions): Decision {
  const { client, io, op, ids, targetId, projectId, returnTo, reload, twins = [], onConfirmed } = o;
  const writer = useWriter(client, io, { returnTo, routeProjectId: projectId });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<MessageKey | null>(null);
  const [left, setLeft] = useState<UnconfirmedWrite | null>(null);
  // 確定した、または対象が操作を受けないと分かった。読み直しの結果が届くまでボタンを押せなくする
  const [closed, setClosed] = useState(false);
  // 直前に押した答え。「新しく送る」は残った件の中身でなく、これを送る
  const [pressed, setPressed] = useState<Pressed | null>(null);
  const onRejected = useCallback((reason: string) => setNote(rejectionNote(reason)), []);
  const withdrawing = useRef(false);
  const confirmed = useRef(onConfirmed);
  confirmed.current = onConfirmed;
  const onGone = useCallback(() => {
    if (!withdrawing.current) confirmed.current();
  }, []);
  const pending = usePendingEntry(io.device, targetId, reload, onRejected, onGone);

  // 先の依頼が受けた答えを、同じ承認を待つほかの依頼へも届ける。版は依頼ごとに違い、要約値は見せた資料のものを使う。
  // 届いたと言えない依頼は一覧に残るので、そこから答えるよう知らせる
  const deliverToTwins = async (sent: Pressed | null): Promise<void> => {
    if (sent === null || sent.twins.length === 0) return;
    const outcomes = await Promise.all(sent.twins.map((twin) => writer.submit(op, sent.values, { ids: twin.ids, check: { ...sent.check, version: twin.version }, together: sent.together }).catch(() => null)));
    if (!outcomes.every((outcome) => outcome?.kind === "confirmed" || outcome?.kind === "pending")) setNote(TWINS_LEFT);
  };

  const settle = async (outcome: WriteOutcome, sent: Pressed | null): Promise<void> => {
    setLeft(null);
    switch (outcome.kind) {
      case "confirmed":
        setNote(null);
        setClosed(true);
        onConfirmed();
        await deliverToTwins(sent);
        reload();
        return;
      case "rejected":
        // 資料が変わったときは新しい資料を読み直して、もう一度押せる
        setNote(rejectionNote(outcome.reason));
        reload();
        return;
      case "unconfirmed":
        setNote(unconfirmedNote(outcome.row));
        if (outcome.row === "changed") setClosed(true);
        else if (outcome.row !== "not_confirmed") setLeft(outcome.pending);
        reload();
        return;
      case "resume":
        setNote("write.resume.note");
        setLeft(outcome.pending);
        return;
      case "busy":
        setNote("write.busy");
        return;
      case "offline":
        setNote("common.needsConnection");
        return;
      case "pending":
        setNote(null);
        await deliverToTwins(sent);
        return;
      case "queued":
      case "aborted":
        setNote(null);
        return;
      default:
        setNote("screens.decision.states.failed");
    }
  };

  const run = async (send: () => Promise<WriteOutcome>, sent: Pressed | null) => {
    setBusy(true);
    setNote(null);
    try {
      await settle(await send(), sent);
    } catch {
      setNote("screens.decision.states.failed");
    } finally {
      setBusy(false);
    }
  };

  const onChecking = useCallback(() => setNote("screens.decision.states.checking"), []);

  return {
    submit: (values, check, sends) => {
      const together = twins.length === 0 ? undefined : { id: newIdempotencyKey(io.clock), targetIds: [targetId, ...twins.map((twin) => twin.targetId)] };
      const sent = { values, check, sends, twins, together };
      setPressed(sent);
      void run(() => writer.submit(op, values, { ids, check, together, onChecking }), sent);
    },
    locked: busy || closed || left !== null,
    note,
    left,
    recheck: () => {
      if (left !== null) void run(() => writer.recheck(left), pressed);
    },
    startAnew: () => {
      if (pressed !== null) void run(() => writer.startAnew({ op, values: pressed.values, ctx: { ids, check: pressed.check, together: pressed.together, onChecking } }), pressed);
    },
    sends: pressed?.sends ?? [],
    pending,
    withdraw: () => {
      const device = io.device;
      if (pending === null || device === null) return;
      setNote(null);
      withdrawing.current = true;
      // まとめて押した答えなので、押した時点の相手の確定待ちも一緒に取り下げる。一覧はその後に変わるので、相手は件から引く
      const { together } = pending;
      const others = together === undefined ? [] : together.targetIds.filter((other) => other !== targetId).map((other) => removeTwin(device, other, together.id));
      void Promise.all([removeEntry(device, pending), Promise.all(others)]).then(([removed, twinsRemoved]) => {
        withdrawing.current = false;
        if (removed && twinsRemoved.every(Boolean)) return;
        setNote(removed ? TWINS_NOT_WITHDRAWN : RESULT_UNKNOWN);
        reload();
      });
    },
  };
}

const HELD_KEYS = {
  paused: "screens.decision.states.held",
  stopped: "screens.decision.states.heldStopped",
  disconnected: "screens.decision.states.heldDisconnected",
  resuming: "screens.decision.states.heldResuming",
  refused: "screens.decision.states.heldRefused",
} as const satisfies Record<AnswerHold["by"], MessageKey>;

type StatusProps = { decision: Decision; state: "waiting" | "answered" | "canceled"; delivery: string | null; held: AnswerHold | null; online: boolean };

// 答えの状態の知らせ。確定待ち・確かめ直し・資料が変わった・待っていない・実行へ渡している。held は、答えを再開かつながるまで待たせているわけ
export function DecisionStatus({ decision, state, delivery, held, online }: StatusProps) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  // 押した後に読み直して待っていなければ、資料の変化でなく「待っていない」を出す
  const note = decision.note === CHANGED && state !== "waiting" ? NOT_WAITING : decision.note;
  return (
    <>
      {state === "canceled" && note !== NOT_WAITING ? <p role="status">{t(NOT_WAITING)}</p> : null}
      {state === "canceled" ? <p className="nd-note">{t("screens.decision.states.canceled")}</p> : null}
      {note === null ? null : (
        <p className="nd-note" role="status">
          {t(note)}
        </p>
      )}
      {state === "answered" && (delivery === "pending" || delivery === "delivering") ? (
        <p className="nd-note" role="status">
          {t(held === null ? "screens.decision.states.delivering" : HELD_KEYS[held.by])}
          {held?.by === "refused" && held.reason !== null ? <> {t(held.reason)}</> : null}
        </p>
      ) : null}
      {decision.left === null ? null : (
        <p>
          <Button needsConnection={!online} onClick={decision.recheck}>
            {t("write.resume.recheck")}
          </Button>
          {state !== "waiting" ? null : (
            <Button needsConnection={!online} onClick={() => setConfirming(true)}>
              {t("write.resume.anew")}
            </Button>
          )}
        </p>
      )}
      <ConfirmDialog
        reason="duplicated"
        open={confirming && decision.left !== null && state === "waiting"}
        title={t("write.resume.title")}
        body={t("write.resume.body")}
        confirmLabel={t("write.resume.anew")}
        onConfirm={() => {
          setConfirming(false);
          decision.startAnew();
        }}
        onClose={() => setConfirming(false)}
      >
        <p>{t("screens.decision.states.willSend")}</p>
        <DetailList items={decision.sends} />
      </ConfirmDialog>
      {state === "waiting" && decision.pending !== null ? (
        <p>
          <PendingBadge deadline={decision.pending.deadline} onWithdraw={decision.withdraw} />
        </p>
      ) : null}
    </>
  );
}

// プロジェクトの名前。枠の projects.list にあれば出し、無ければ ID を出す（このページの操作の表に projects.list は無い）
export const projectNameOf = (frame: FrameState, projectId: string): string => frame.projectNames.get(projectId) ?? projectId;

export function WaitingFor({ since, now }: { since: string; now: number }) {
  const { t, locale, timeZone } = useI18n();
  return <span className="nd-note">{t("screens.approvals.items.waitingFor", { time: formatElapsed(since, now, { locale, timeZone }) })}</span>;
}

export function Waiting({ since, now }: { since: string | null; now: number }) {
  if (since === null) return null;
  return (
    <>
      <TimeText iso={since} mode="relative" />{" "}
      <WaitingFor since={since} now={now} />
    </>
  );
}

/** 依頼の答えの書きかけの置き場。答えの欄を出す所（approval-answer.tsx）が、依頼ごとに渡す */
export const KeptAnswerContext = createContext<KeptDrafts>(NO_KEPT_DRAFTS);

const ANSWER_DRAFTS = ["rejecting", "reason", "option", "word", "step"] as const;

/** 答えが決まった依頼の、書きかけを消す */
export function forgetAnswerDraft(kept: KeptDrafts): void {
  for (const name of ANSWER_DRAFTS) kept.write(name, null);
}

/** 答えの欄の値。ほかの依頼へ移って欄が外れても、戻ったときに同じ値を出す。empty は何も書いていないときの値 */
export function useAnswerDraft<T extends string | number | boolean | null>(name: (typeof ANSWER_DRAFTS)[number], empty: T): [T, (value: T) => void] {
  const kept = useContext(KeptAnswerContext);
  const [value, setValue] = useState<T>(() => (kept.read(name) as T | null) ?? empty);
  const change = (next: T) => {
    setValue(next);
    kept.write(name, next === empty ? null : next);
  };
  return [value, change];
}

/** hint は欄の上に添える案内（書いてはいけないものなど）。読み上げでも欄の説明として読む */
type ReasonFieldProps = { id: string; label: string; value: string; onChange: (value: string) => void; errorKey: MessageKey | undefined; hint?: string };

export function ReasonField({ id, label, value, onChange, errorKey, hint }: ReasonFieldProps) {
  useDraft(value);
  const described = [...(hint === undefined ? [] : [`${id}-hint`]), ...(errorKey === undefined ? [] : [`${id}-error`])].join(" ");
  return (
    <div className="nd-field">
      <label htmlFor={id}>{label}</label>
      {hint === undefined ? null : (
        <p className="nd-note" id={`${id}-hint`} data-part="field-hint">
          {hint}
        </p>
      )}
      <textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={errorKey !== undefined}
        aria-describedby={described === "" ? undefined : described}
      />
      <FieldError id={`${id}-error`} errorKey={errorKey} />
    </div>
  );
}

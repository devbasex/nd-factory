import type { ItemOf, ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type FormEvent, Fragment, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { CREATE, WITHDRAW } from "../offline/conversation.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DocumentBody } from "../ui/document-body.tsx";
import { useDraft } from "../ui/draft.ts";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useScreenRead } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { useWriter } from "./shared/use-writer.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";
import type { UnconfirmedWrite, WriteOutcome } from "./shared/write.ts";

// オーガナイザーの会話（R15 と、R2 の PC とタブレットの幅の右の段）。項目の種類ごとの出し方・立てた人だけの入力欄・取り下げ
// （web-screens.md の「会話」、organizer.md の「会話」）

type OpNamed<N> = Extract<(typeof OPERATIONS)[number], { name: N }>;
type Ok<N> = Extract<ResultOf<OpNamed<N>>, { ok: true }>;

export type OrganizerRow = Ok<"organizers.get">["item"];
type MessageRow = Ok<"organizer_messages.list">["items"][number];
// 写しの行。端末だけの投稿の先映しは answer_tag を持ち、送る前は message_id を持たない
type ShownRow = Omit<MessageRow, "message_id"> & { message_id: string | null; answer_tag?: string };

// 端末だけの投稿の行が持たない項目の既定の値。端末が先映しした行（offline/conversation.ts の overlayConversation）は、
// 種類・本文・時刻と項目の ID だけを持つので、描く前にほかの項目を埋める（埋めないと、リンクの行き先を作れない）
const blankRow = (organizer: Pick<OrganizerRow, "organizer_id" | "project_id">) => ({
  organizer_id: organizer.organizer_id,
  project_id: organizer.project_id,
  author_name: null,
  delivered_at: null,
  withdrawn_at: null,
  answered_at: null,
  withdraws: null,
  sprint_id: null,
  approval_id: null,
  question_id: null,
  state_change: null,
  stop_reason: null,
});

// 会話を読み書きする 2 つのルート。どちらの表も organizer_messages の 3 つの操作を持つ
type ChatRoute = "R2" | "R15";
type ChatClient = RouteClient<"R15">;

// 人の項目の種類は、送る操作の定義のアイテムから引く
type HumanKind = ItemOf<OpNamed<"organizer_messages.create">>["kind"];
// 種類の過不足は型検査が落とすので、種類の並びはこの表の鍵から作る
const KIND_KEYS: Record<HumanKind, MessageKey> = {
  instruction: "screens.organizerChat.kinds.instruction",
  question: "screens.organizerChat.kinds.question",
  issue_request: "screens.organizerChat.kinds.issue_request",
};
const HUMAN_KINDS = Object.keys(KIND_KEYS) as HumanKind[];
const isHuman = (kind: string): kind is HumanKind => Object.hasOwn(KIND_KEYS, kind);

// 会話の項目の答えた後の印（送った・取り下げた）を待つ間に出す、押した項目の先映し
type Local = { answerTag: string; kind: HumanKind; body: string; at: string };

/** 立てた人か。読めない自分の ID はどの人とも一致しない */
const isCreator = (organizer: Pick<OrganizerRow, "created_by">, self: string | null): boolean =>
  self !== null && organizer.created_by === self;

function Badge({ row }: { row: ShownRow }) {
  const { t } = useI18n();
  if (!isHuman(row.kind) || row.withdrawn_at !== null) return null;
  if (row.message_id === null) return <StatusBadge tone="pending" labelKey="screens.organizerChat.states.unsent" />;
  if (row.delivered_at === null) return <StatusBadge tone="pending" labelKey="screens.organizerChat.states.cached" />;
  return <span className="nd-note">{t("screens.organizerChat.states.delivered")}</span>;
}

// 渡す前の人の項目だけを取り下げられる。端末だけの項目は端末で消す
const withdrawable = (row: ShownRow): boolean =>
  isHuman(row.kind) && row.withdrawn_at === null && (row.message_id === null || row.delivered_at === null);

const STATE_KEYS: Record<NonNullable<MessageRow["state_change"]>, MessageKey> = {
  paused: "screens.organizerChat.stateChanges.paused",
  stopped: "screens.organizerChat.stateChanges.stopped",
  resumed: "screens.organizerChat.stateChanges.resumed",
  ended: "screens.organizerChat.stateChanges.ended",
};

type ItemProps = {
  row: ShownRow;
  canWithdraw: boolean;
  onWithdraw: (row: ShownRow) => void;
  // 項目のメニューの「理由を添えて取り下げる」
  onAskReason: (row: ShownRow) => void;
};

function Item({ row, canWithdraw, onWithdraw, onAskReason }: ItemProps) {
  const { t } = useI18n();
  const projectId = row.project_id;
  const sprintPath = row.sprint_id === null ? null : generatePath(routePath("R5"), { projectId, sprintId: row.sprint_id });
  if (isHuman(row.kind)) {
    return (
      <li className="nd-msg" data-kind="human" data-message={row.message_id ?? undefined}>
        <p className="nd-note">
          {row.author_name === null ? null : <span>{row.author_name}</span>} <span>{t(KIND_KEYS[row.kind])}</span>{" "}
          <TimeText iso={row.created_at} mode="relative" />
        </p>
        <p className="nd-msg-body">{row.body}</p>
        <p className="nd-msg-state">
          <Badge row={row} />
          {canWithdraw && withdrawable(row) ? <Button onClick={() => onWithdraw(row)}>{t("screens.organizerChat.actions.withdraw")}</Button> : null}
        </p>
        {canWithdraw && withdrawable(row) ? (
          <details className="nd-msg-menu">
            <summary>{t("screens.organizerChat.actions.menu")}</summary>
            <Button onClick={() => onAskReason(row)}>{t("screens.organizerChat.actions.withdrawWithReason")}</Button>
          </details>
        ) : null}
      </li>
    );
  }
  switch (row.kind) {
    case "answer":
      return (
        <li className="nd-msg" data-kind="answer">
          <p className="nd-note">
            <TimeText iso={row.created_at} mode="relative" />
          </p>
          <DocumentBody markdown={row.body ?? ""} links="app-or-github" />
        </li>
      );
    case "phase_report":
    case "lane_event":
      return (
        <li className="nd-msg" data-kind="line">
          <span>{row.body}</span>
          {sprintPath === null ? null : <Link to={sprintPath}>{t("screens.organizerChat.items.sprint")}</Link>}
        </li>
      );
    case "approval_waiting":
    case "question_waiting": {
      const approval = row.kind === "approval_waiting";
      const to =
        approval && row.approval_id !== null
          ? generatePath(routePath("R6"), { projectId, approvalId: row.approval_id })
          : !approval && row.question_id !== null
            ? generatePath(routePath("R7"), { projectId, questionId: row.question_id })
            : null;
      return (
        <li className="nd-msg" data-kind="boxed">
          <StatusBadge tone="waiting" labelKey={approval ? "screens.organizerChat.items.approval" : "screens.organizerChat.items.question"} />
          {row.answered_at === null ? null : <StatusBadge tone="done" labelKey="screens.organizerChat.items.answered" />}
          <p>{row.body}</p>
          {to === null ? null : <Link to={to}>{t(approval ? "screens.organizerChat.items.openApproval" : "screens.organizerChat.items.openQuestion")}</Link>}
          <p className="nd-note">{t("screens.organizerChat.items.approveElsewhere")}</p>
        </li>
      );
    }
    case "organizer_state":
      return (
        <li className="nd-msg" data-kind="state">
          {row.state_change === null ? null : t(STATE_KEYS[row.state_change])}
          {row.stop_reason === null ? null : <span className="nd-note"> {t(reasonKey(row.stop_reason))}</span>}
        </li>
      );
    default:
      // 取り下げの項目は、取り下げた項目と一緒に出さない
      return null;
  }
}

// 送った結果ごとに入力欄の下へ出す文。送れた・止めたときは null
function sendNote(outcome: WriteOutcome): MessageKey | null {
  switch (outcome.kind) {
    case "queued":
    case "confirmed":
    case "aborted":
      return null;
    case "rejected":
      return reasonKey(outcome.reason);
    case "offline":
      return "common.needsConnection";
    case "unconfirmed":
      return "screens.organizerChat.states.sendUnconfirmed";
    case "resume":
      return "write.resume.note";
    case "busy":
      return "write.busy";
    default:
      return "screens.organizerChat.states.sendFailed";
  }
}

type ComposerProps = { onSend: (values: { kind: HumanKind; body: string }) => Promise<WriteOutcome | null> };

function Composer({ onSend }: ComposerProps) {
  const { t } = useI18n();
  const [kind, setKind] = useState<HumanKind>("instruction");
  const [body, setBody] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [note, setNote] = useState<MessageKey | null>(null);
  useDraft(body);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const values = { kind, body };
    const invalid = fieldErrorsOf(checkFields(CREATE, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    const outcome = await onSend(values);
    if (outcome === null) return;
    if (outcome.kind === "queued" || outcome.kind === "confirmed") setBody("");
    if (outcome.kind !== "aborted") setNote(sendNote(outcome));
  };
  const bodyError = errors["body"];
  return (
    <form className="nd-composer" onSubmit={(event) => void submit(event)} noValidate>
      <SelectField
        label={t("fields.organizer_messages_create.kind.label")}
        value={kind}
        options={HUMAN_KINDS.map((k) => ({ value: k, label: t(KIND_KEYS[k]) }))}
        onChange={(value) => setKind(isHuman(value) ? value : "instruction")}
      />
      <div className="nd-field">
        <label htmlFor="nd-composer-body">{t("fields.organizer_messages_create.body.label")}</label>
        <textarea
          id="nd-composer-body"
          name="body"
          value={body}
          onChange={(event) => setBody(event.target.value)}
          aria-invalid={bodyError !== undefined}
          aria-describedby={bodyError === undefined ? undefined : "nd-composer-body-error"}
        />
        {bodyError === undefined ? null : (
          <span className="nd-error" id="nd-composer-body-error">
            {t(bodyError)}
          </span>
        )}
      </div>
      <span className="nd-button-box">
        <button type="submit" className="nd-button" data-variant="primary">
          {t("screens.organizerChat.actions.send")}
        </button>
      </span>
      {note === null ? null : (
        <p className="nd-note" role="status">
          {t(note)}
        </p>
      )}
    </form>
  );
}

// 理由の欄（任意）つきの取り下げの確認。理由が空なら添えずに取り下げる
function WithdrawDialog({ onConfirm, onClose }: { onConfirm: (reason: string | undefined) => void; onClose: () => void }) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  useDraft(reason);
  const [errors, setErrors] = useState<FieldErrors>({});
  const confirm = () => {
    const value = reason === "" ? undefined : reason;
    const invalid = fieldErrorsOf(checkFields(WITHDRAW, value === undefined ? {} : { reason: value }));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    onConfirm(value);
  };
  const error = errors["reason"];
  return (
    <ConfirmDialog
      open
      title={t("screens.organizerChat.withdrawDialog.title")}
      body={t("screens.organizerChat.withdrawDialog.body")}
      confirmLabel={t("screens.organizerChat.actions.withdraw")}
      onConfirm={confirm}
      onClose={onClose}
    >
      <div className="nd-field">
        <label htmlFor="nd-withdraw-reason">{t("fields.organizer_messages_withdraw.reason.label")}</label>
        <textarea
          id="nd-withdraw-reason"
          name="reason"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-invalid={error !== undefined}
          aria-describedby={error === undefined ? undefined : "nd-withdraw-reason-error"}
        />
        {error === undefined ? null : (
          <span className="nd-error" id="nd-withdraw-reason-error">
            {t(error)}
          </span>
        )}
      </div>
    </ConfirmDialog>
  );
}

// 末尾から 48 px 以内なら、流れの末尾に付いているとみなす
const FOLLOW_SLACK_PX = 48;

type Scroller = { top(): number; height(): number; view(): number; to(top: number): void; self: boolean };

// 流れが自分でスクロールする幅（R2 の右の段）では流れの中を、ほかでは画面（ページ）をスクロールの対象にする
function scrollerOf(flow: HTMLElement): Scroller {
  if (getComputedStyle(flow).overflowY === "auto") {
    return { self: true, top: () => flow.scrollTop, height: () => flow.scrollHeight, view: () => flow.clientHeight, to: (top) => void (flow.scrollTop = top) };
  }
  const root = document.scrollingElement ?? document.documentElement;
  return { self: false, top: () => root.scrollTop, height: () => root.scrollHeight, view: () => window.innerHeight, to: (top) => window.scrollTo?.(0, top) };
}

/** 末尾に付いているかを scroll の事象で保ち、付いていない間に増えた単位を数える（R15 と R17 が共通で使う） */
function useFollowTail(
  flow: RefObject<HTMLElement | null>,
  followKey: string | null,
  keys: readonly string[],
): { atEnd: boolean; unseen: number; jumpToEnd(): void } {
  const [atEnd, setAtEnd] = useState(true);
  const atEndRef = useRef(true);
  // 末尾に付いていたときの最後の単位の鍵（これより後ろが「新しい発言」）
  const [baseline, setBaseline] = useState<string | null>(null);
  const lastKey = keys.at(-1) ?? null;

  useEffect(() => {
    const element = flow.current;
    if (element === null) return;
    const update = () => {
      const scroller = scrollerOf(element);
      // ページ全体のスクロールでは、流れの下端が画面の下端から離れているかで見る
      const value = scroller.self
        ? scroller.height() - scroller.top() - scroller.view() <= FOLLOW_SLACK_PX
        : element.getBoundingClientRect().bottom - window.innerHeight <= FOLLOW_SLACK_PX;
      atEndRef.current = value;
      setAtEnd(value);
    };
    element.addEventListener("scroll", update);
    window.addEventListener("scroll", update, { passive: true });
    return () => {
      element.removeEventListener("scroll", update);
      window.removeEventListener("scroll", update);
    };
  }, [flow]);

  const jumpToEnd = useCallback(() => {
    const element = flow.current;
    if (element === null) return;
    if (getComputedStyle(element).overflowY === "auto") element.scrollTop = element.scrollHeight;
    else element.parentElement?.querySelector(":scope > .nd-chat-end")?.scrollIntoView?.({ block: "end" });
    atEndRef.current = true;
    setAtEnd(true);
  }, [flow]);

  // 開いたときと末尾が変わったとき、付いていれば末尾へ送る。付いていなければ送らない
  useEffect(() => {
    if (followKey === null) return;
    if (atEndRef.current) jumpToEnd();
  }, [followKey, jumpToEnd]);

  useEffect(() => {
    if (atEnd) setBaseline(lastKey);
  }, [atEnd, lastKey]);

  const at = baseline === null ? -1 : keys.indexOf(baseline);
  const unseen = atEnd || baseline === null || at < 0 ? 0 : keys.length - 1 - at;
  return { atEnd, unseen, jumpToEnd };
}

export type ConversationFlowProps = {
  label: string;
  items: readonly { key: string; node: ReactNode }[];
  // 古い分を前に足す。無ければ「古い分を読む」を出さない
  onLoadOlder: (() => void) | null;
  followKey: string | null;
  olderLabel?: string;
  dataState?: string | undefined;
  // 流れの下端に出す、新しい発言の数の文（無ければ出さない）
  unseenLabel?: (count: number) => string;
  // 流れの頭に出す注記（「これより前は、つながると読めます」など）
  head?: ReactNode;
};

/** 会話の流れの入れ物。末尾に付いているかを見て送り、「新しい発言 N 件」と「古い分を読む」を出し、前に足したとき位置を保つ（R15 と R17 が使う） */
export function ConversationFlow({ label, items, onLoadOlder, followKey, olderLabel, dataState, unseenLabel, head }: ConversationFlowProps) {
  const flowRef = useRef<HTMLOListElement>(null);
  const keys = useMemo(() => items.map((item) => item.key), [items]);
  const { unseen, jumpToEnd } = useFollowTail(flowRef, followKey, keys);
  // 古い分を前に足す前に、見えていた最初の単位（末尾から数えた位置）と、その単位の画面の上端からの距離を覚える。
  // 足した後に、その単位が同じ距離に戻るようにスクロールを直す（overflow-anchor と、画面の外の単位の高さの見積もりに頼らない）
  const anchor = useRef<{ fromEnd: number; offset: number; first: string | null } | null>(null);
  const firstKey = keys[0] ?? null;

  const loadOlder = () => {
    const element = flowRef.current;
    if (element !== null) {
      const scroller = scrollerOf(element);
      const edge = scroller.self ? element.getBoundingClientRect().top : 0;
      const children = [...element.children];
      const index = children.findIndex((child) => child.getBoundingClientRect().bottom > edge);
      const child = children[index];
      if (child !== undefined) anchor.current = { fromEnd: children.length - index, offset: child.getBoundingClientRect().top - edge, first: firstKey };
    }
    onLoadOlder?.();
  };

  // 足した単位が画面の外にあると、描画を省くために高さを見積もりで置くので、描き直しで高さが変わる。
  // 数フレームのあいだ、覚えた単位を同じ距離に保つ。利用者が自分でスクロールしたらやめる
  const settling = useRef<number | null>(null);
  useLayoutEffect(() => {
    const element = flowRef.current;
    const saved = anchor.current;
    if (element === null || saved === null || firstKey === saved.first) return;
    anchor.current = null;
    const scroller = scrollerOf(element);
    const edge = () => (scroller.self ? element.getBoundingClientRect().top : 0);
    const child = element.children[element.children.length - saved.fromEnd];
    if (child === undefined) return;
    const correct = () => {
      const gap = child.getBoundingClientRect().top - edge() - saved.offset;
      if (Math.abs(gap) >= 1) scroller.to(scroller.top() + gap);
    };
    correct();
    let frames = 0;
    let stopped = false;
    const stop = () => {
      stopped = true;
      window.removeEventListener("wheel", stop);
      window.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
    };
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    const step = () => {
      if (stopped || frames >= 12) return stop();
      frames += 1;
      correct();
      settling.current = window.requestAnimationFrame(step);
    };
    settling.current = window.requestAnimationFrame(step);
  }, [firstKey]);
  useEffect(
    () => () => {
      if (settling.current !== null) window.cancelAnimationFrame(settling.current);
    },
    [],
  );

  return (
    <>
      {head}
      {onLoadOlder === null ? null : (
        <p className="nd-chat-older">
          <Button onClick={loadOlder}>{olderLabel ?? label}</Button>
        </p>
      )}
      {/* 自分でスクロールする幅では、押せる項目が無くてもキーボードで送れるようにする */}
      <ol ref={flowRef} tabIndex={0} aria-label={label} className="nd-chat-flow" data-state={dataState}>
        {items.map((item) => (
          <Fragment key={item.key}>{item.node}</Fragment>
        ))}
      </ol>
      <div role="status" className="nd-chat-unseen">
        {unseen > 0 && unseenLabel !== undefined ? <Button onClick={jumpToEnd}>{unseenLabel(unseen)}</Button> : null}
      </div>
      <div className="nd-chat-end" />
    </>
  );
}

export type ConversationProps = {
  route: ChatRoute;
  client: RouteClient<"R2"> | RouteClient<"R15">;
  io: ScreenIo;
  self: string | null;
  organizer: OrganizerRow;
  returnTo: string;
};

/** 会話の流れと入力欄。organizer は一覧か 1 件の読み出しで読んだ行 */
export function Conversation({ client: anyClient, io, self, organizer, returnTo }: ConversationProps) {
  const { t, now } = useI18n();
  // R2 と R15 の表はどちらも会話の 3 つの操作を持つので、R15 のクライアントの型で呼ぶ
  const client = anyClient as ChatClient;
  const organizerId = organizer.organizer_id;
  const conversation = useMemo(() => ({ organizerId, projectId: organizer.project_id }), [organizerId, organizer.project_id]);
  const spec = useMemo(
    () => ({
      reads: [{ op: "organizer_messages.list" as const, item: { organizer_id: organizerId }, pages: "first" as const }] as const,
      // 時系列の昇順で、続きのページは古い方。先頭に足す
      order: "prepend" as const,
      snapshot: { kind: "organizer-messages" as const, targetId: organizerId },
      projectId: organizer.project_id,
      offline: "readable" as const,
      overlaid: true as const,
      returnTo,
      select: (parts: Readonly<Record<string, unknown>>) => (parts["organizer_messages.list"] ?? []) as ShownRow[],
    }),
    [organizerId, organizer.project_id, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const writer = useWriter(client, io, { returnTo, routeProjectId: organizer.project_id });
  const [local, setLocal] = useState<Local[]>([]);
  // 取り下げを押した項目は、結果を待たずに隠す
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  // 送る列へ置いた取り下げの件。送り終えた後に読み直した行で、隠したままにするかを決める。
  // 値は外すと決めた時点の写し（これと違う写しが届いてから決める）
  const released = useRef(new Map<string, unknown>());
  const [note, setNote] = useState<MessageKey | null>(null);
  const creator = isCreator(organizer, self);
  const ended = organizer.state === "ended";
  const { reload } = read;
  useVisibleReload(reload, io);

  // キャッシュして送った件は、送る列から無くなったら読み直す
  const afterQueued = useCallback(async () => {
    reload();
    await io.device?.sent(organizerId);
    reload();
  }, [io.device, organizerId, reload]);

  // 照合できない間の印があるときは、確認のダイアログの後に新しいキーで送る
  const [blind, setBlind] = useState<{ values: { kind: HumanKind; body: string }; done: (o: WriteOutcome) => void } | null>(null);
  const ctx = { ids: { organizer_id: organizerId } };

  // 結果を確かめられていない投稿の記録。残っている間は同じ会話への投稿が同じ記録を返すので、
  // 「確かめ直す」と「新しく送る」（確認のダイアログの後）を出す
  const [left, setLeft] = useState<UnconfirmedWrite | null>(null);
  const [anewOpen, setAnewOpen] = useState(false);

  const settle = (outcome: WriteOutcome, values: { kind: HumanKind; body: string } | null) => {
    if (outcome.kind === "resume") setLeft(outcome.pending);
    else if (outcome.kind === "unconfirmed") {
      // 届いたかどうかが分からない。会話を読み直し、記録が残っていれば確かめ直せるようにする
      setLeft(outcome.row === "not_confirmed" ? null : outcome.pending);
      reload();
    } else if (outcome.kind !== "busy" && outcome.kind !== "aborted") setLeft(null);
    if (outcome.kind === "queued" && values !== null) {
      const entry = { answerTag: outcome.answerTag, ...values, at: new Date(now()).toISOString() };
      setLocal((list) => [...list, entry]);
      // 端末が送り終えて読み直すまでは、押した項目を先に出しておく
      void afterQueued().then(() => setLocal((list) => list.filter((l) => l.answerTag !== entry.answerTag)));
    } else if (outcome.kind === "confirmed") reload();
  };

  const send = async (values: { kind: HumanKind; body: string }): Promise<WriteOutcome | null> => {
    const outcome = await writer.submit(CREATE, values, ctx);
    if (outcome.kind === "confirm-first") {
      // 確認のダイアログの結果を、入力欄へ後から返す
      return new Promise((resolve) => setBlind({ values, done: resolve }));
    }
    settle(outcome, values);
    return outcome;
  };

  const sendAnew = async () => {
    if (blind === null) return;
    setBlind(null);
    const outcome = await writer.startAnew({ op: CREATE, values: blind.values, ctx });
    settle(outcome, blind.values);
    blind.done(outcome);
  };

  const unhideKey = useCallback(
    (key: string) =>
      setHidden((set) => {
        const next = new Set(set);
        next.delete(key);
        return next;
      }),
    [],
  );

  // 今の写し。読めていないときは null
  const source: readonly ShownRow[] | null =
    read.kind === "rows" || read.kind === "empty" ? read.value : read.kind === "offline" ? (read.value ?? null) : null;
  const sourceRef = useRef(source);
  sourceRef.current = source;

  // 送る列の取り下げは後で拒まれることがある（409 already_delivered など）。送り終えて読み直した写しで、
  // 項目がまだ取り下げられていなければ会話へ戻し、取り下げられなかったことを出す。
  // 読み直しは先に端末の写し（stale）を出す。これは送る前に読んだ写しなので、ネットワークで読み直した写しが届くまで決めない
  const fresh = read.kind === "empty" || (read.kind === "rows" && !read.stale);
  useEffect(() => {
    if (source === null || !fresh) return;
    for (const [key, before] of released.current) {
      if (before === source) continue;
      released.current.delete(key);
      unhideKey(key);
      const row = source.find((r) => r.message_id === key || r.answer_tag === key);
      if (row !== undefined && row.withdrawn_at === null) {
        setNote(row.delivered_at === null ? "screens.organizerChat.states.withdrawFailed" : reasonKey("already_delivered"));
      }
    }
  }, [source, fresh, unhideKey]);

  // 送る列へ置いた取り下げを送り終えたら読み直し、読み直した行で隠すかを決める
  const releaseAfterQueued = (key: string) => {
    void afterQueued().then(() => {
      released.current.set(key, sourceRef.current);
    });
  };

  const recheckLeft = async () => {
    if (left === null) return;
    setNote(null);
    const outcome = await writer.recheck(left);
    settle(outcome, null);
    setNote(sendNote(outcome));
  };

  const startLeftAnew = async () => {
    setAnewOpen(false);
    if (left === null) return;
    setNote(null);
    const outcome = await writer.startAnew(left);
    settle(outcome, null);
    setNote(sendNote(outcome));
  };

  // 理由の欄を出している項目
  const [asking, setAsking] = useState<ShownRow | null>(null);

  const withdraw = async (row: ShownRow, reason?: string) => {
    const key = row.message_id ?? row.answer_tag ?? "";
    // 取り下げられなかった項目は元に戻す
    const unhide = () => unhideKey(key);
    setHidden((set) => new Set(set).add(key));
    setNote(null);
    if (row.message_id === null) {
      if (row.answer_tag === undefined || io.device === null || io.device === undefined) {
        unhide();
        setNote("screens.organizerChat.states.withdrawFailed");
        return;
      }
      const result = await io.device.withdraw(row.answer_tag, conversation, ...(reason === undefined ? [] : [reason]));
      if (result === "removed") {
        setLocal((list) => list.filter((l) => l.answerTag !== row.answer_tag));
        reload();
      } else if (result === "enqueued") {
        // 取り下げの件を送る列に置いた。端末が送り終えたら読み直し、取り下げられたかを読み直した行で決める
        releaseAfterQueued(key);
      } else {
        // held: 送信が始まっていて、届いたかが分からない。保留の一覧で確かめてもらう
        // unconfirmed: 送り終えたが、項目の ID をまだ受け取っておらず取り下げられない
        unhide();
        setNote(result === "held" ? "screens.organizerChat.states.withdrawHeld" : "screens.organizerChat.states.withdrawUnconfirmed");
        reload();
      }
      return;
    }
    const values = reason === undefined ? {} : { reason };
    const outcome = await writer.submit(WITHDRAW, values, { ids: { message_id: row.message_id, organizer_id: organizerId } });
    if (outcome.kind === "queued") releaseAfterQueued(key);
    else if (outcome.kind === "confirmed") reload();
    else {
      // 取り下げられなかった項目は元に戻し、理由を出す
      unhide();
      setNote(outcome.kind === "rejected" ? reasonKey(outcome.reason) : outcome.kind === "offline" ? "common.needsConnection" : "screens.organizerChat.states.withdrawFailed");
      reload();
    }
  };

  const blank = blankRow(organizer);
  const rows: readonly ShownRow[] = (source ?? []).map((r) => ({ ...blank, ...r }));
  const tags = new Set(rows.map((r) => r.answer_tag));
  const shown = [
    ...rows,
    ...local
      .filter((l) => !tags.has(l.answerTag))
      .map(
        (l): ShownRow => ({ ...blank, message_id: null, answer_tag: l.answerTag, kind: l.kind, body: l.body, created_at: l.at }),
      ),
  ].filter((r) => r.withdrawn_at === null && !hidden.has(r.message_id ?? r.answer_tag ?? ""));

  const latest = shown.at(-1);
  const latestKey = latest?.message_id ?? latest?.answer_tag ?? null;

  return (
    <section className="nd-chat" aria-label={t("screens.organizerChat.items.flow")}>
      {read.kind === "loading" ? <Loading /> : null}
      {read.kind === "error" ? <ErrorNotice code="unavailable" onRetry={reload} /> : null}
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      <ConversationFlow
        label={t("screens.organizerChat.items.flow")}
        olderLabel={t("screens.organizerChat.actions.older")}
        dataState={read.kind === "loading" ? undefined : "messages"}
        followKey={latestKey}
        onLoadOlder={read.loadMore}
        items={shown.map((row) => ({
          key: row.message_id ?? row.answer_tag ?? "",
          node: <Item row={row} canWithdraw={creator && !ended} onWithdraw={(r) => void withdraw(r)} onAskReason={setAsking} />,
        }))}
      />
      {note === null ? null : (
        <p className="nd-note" role="status">
          {t(note)}
        </p>
      )}
      {left === null || ended || !creator ? null : (
        <p className="nd-chat-left" data-state="unconfirmed">
          <Button needsConnection={!io.online()} onClick={() => void recheckLeft()}>
            {t("write.resume.recheck")}
          </Button>
          <Button needsConnection={!io.online()} onClick={() => setAnewOpen(true)}>
            {t("write.resume.anew")}
          </Button>
        </p>
      )}
      {ended ? null : creator ? <Composer onSend={send} /> : <p className="nd-note" data-composer="creator-only">{t("screens.organizerChat.states.creatorOnly")}</p>}
      {asking === null ? null : (
        <WithdrawDialog
          onConfirm={(reason) => {
            setAsking(null);
            void withdraw(asking, reason);
          }}
          onClose={() => setAsking(null)}
        />
      )}
      <ConfirmDialog
        open={blind !== null}
        title={t("write.blind.title")}
        body={t("write.blind.body")}
        confirmLabel={t("write.blind.action")}
        onConfirm={() => void sendAnew()}
        onClose={() => {
          blind?.done({ kind: "aborted" });
          setBlind(null);
        }}
      />
      <ConfirmDialog
        open={anewOpen}
        title={t("write.resume.title")}
        body={t("write.resume.body")}
        confirmLabel={t("write.resume.anew")}
        onConfirm={() => void startLeftAnew()}
        onClose={() => setAnewOpen(false)}
      />
    </section>
  );
}

import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type FormEvent, useCallback, useMemo, useState } from "react";
import { generatePath, Link } from "react-router";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatDateTime } from "../i18n/format.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DocumentBody } from "../ui/document-body.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { checkFields, type FieldErrors } from "./shared/form.ts";
import { useScreenRead } from "./shared/read.ts";
import { useWriter } from "./shared/use-writer.ts";
import type { WriteOutcome } from "./shared/write.ts";

// オーガナイザーの会話（R15 と、R2 の PC とタブレットの幅の右の段）。項目の種類ごとの出し方・立てた人だけの入力欄・取り下げ
// （screens.md の「オーガナイザー（一覧と会話）」、organizer.md の「会話の項目」）

type OpNamed<N> = Extract<(typeof OPERATIONS)[number], { name: N }>;
type Ok<N> = Extract<ResultOf<OpNamed<N>>, { ok: true }>;

export type OrganizerRow = Ok<"organizers.get">["item"];
type MessageRow = Ok<"organizer_messages.list">["items"][number];
// 写しの行。端末だけの投稿の先映しは answer_tag を持ち、送る前は message_id を持たない
type ShownRow = Omit<MessageRow, "message_id"> & { message_id: string | null; answer_tag?: string };

// 会話を読み書きする 2 つのルート。どちらの表も organizer_messages の 3 つの操作を持つ
type ChatRoute = "R2" | "R15";
type ChatClient = RouteClient<"R15">;

const HUMAN_KINDS = ["instruction", "question", "issue_request"] as const;
type HumanKind = (typeof HUMAN_KINDS)[number];
const isHuman = (kind: string): kind is HumanKind => (HUMAN_KINDS as readonly string[]).includes(kind);

const CREATE = "organizer_messages.create";
const WITHDRAW = "organizer_messages.withdraw";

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

const KIND_KEYS: Record<HumanKind, MessageKey> = {
  instruction: "screens.organizerChat.kinds.instruction",
  question: "screens.organizerChat.kinds.question",
  issue_request: "screens.organizerChat.kinds.issue_request",
};

const STATE_KEYS: Record<NonNullable<MessageRow["state_change"]>, MessageKey> = {
  paused: "screens.organizerChat.stateChanges.paused",
  stopped: "screens.organizerChat.stateChanges.stopped",
  resumed: "screens.organizerChat.stateChanges.resumed",
  ended: "screens.organizerChat.stateChanges.ended",
};

function Item({ row, canWithdraw, onWithdraw }: { row: ShownRow; canWithdraw: boolean; onWithdraw: (row: ShownRow) => void }) {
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

type ComposerProps = { onSend: (values: { kind: HumanKind; body: string }) => Promise<WriteOutcome | null> };

function Composer({ onSend }: ComposerProps) {
  const { t } = useI18n();
  const [kind, setKind] = useState<HumanKind>("instruction");
  const [body, setBody] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [note, setNote] = useState<MessageKey | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const values = { kind, body };
    const checked = checkFields(CREATE, values);
    if (!checked.ok) {
      setErrors("errors" in checked ? checked.errors : {});
      return;
    }
    setErrors({});
    const outcome = await onSend(values);
    if (outcome === null) return;
    if (outcome.kind === "queued" || outcome.kind === "confirmed") {
      setBody("");
      setNote(null);
    } else if (outcome.kind === "rejected") setNote(reasonKey(outcome.reason));
    else if (outcome.kind === "offline") setNote("common.needsConnection");
    else if (outcome.kind !== "aborted") setNote("screens.organizerChat.states.sendFailed");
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
  const { t, now, locale, timeZone } = useI18n();
  // R2 と R15 の表はどちらも会話の 3 つの操作を持つので、R15 のクライアントの型で呼ぶ
  const client = anyClient as ChatClient;
  const organizerId = organizer.organizer_id;
  const conversation = useMemo(() => ({ organizerId, projectId: organizer.project_id }), [organizerId, organizer.project_id]);
  const spec = useMemo(
    () => ({
      reads: [{ op: "organizer_messages.list" as const, item: { organizer_id: organizerId }, pages: "first" as const }] as const,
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
  const [note, setNote] = useState<MessageKey | null>(null);
  const creator = isCreator(organizer, self);
  const ended = organizer.state === "ended";
  const { reload } = read;

  // キャッシュして送った件は、端末が送り終えたら読み直す
  const afterQueued = useCallback(async () => {
    reload();
    await io.device?.sent();
    reload();
  }, [io.device, reload]);

  // 照合できない間の印があるときは、確認のダイアログの後に新しいキーで送る
  const [blind, setBlind] = useState<{ values: { kind: HumanKind; body: string }; done: (o: WriteOutcome) => void } | null>(null);
  const ctx = { ids: { organizer_id: organizerId } };

  const settle = (outcome: WriteOutcome, values: { kind: HumanKind; body: string }) => {
    if (outcome.kind === "queued") {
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

  const withdraw = async (row: ShownRow) => {
    const key = row.message_id ?? row.answer_tag ?? "";
    // 取り下げられなかった項目は元に戻す
    const unhide = () =>
      setHidden((set) => {
        const next = new Set(set);
        next.delete(key);
        return next;
      });
    setHidden((set) => new Set(set).add(key));
    setNote(null);
    if (row.message_id === null) {
      if (row.answer_tag === undefined || io.device === null || io.device === undefined) {
        unhide();
        setNote("screens.organizerChat.states.withdrawFailed");
        return;
      }
      const result = await io.device.withdraw(row.answer_tag, conversation);
      if (result === "removed") {
        setLocal((list) => list.filter((l) => l.answerTag !== row.answer_tag));
        reload();
      } else if (result === "enqueued") {
        // 取り下げの件を送る列に置いた。端末が送り終えたら読み直す
        void afterQueued();
      } else {
        // held: 送信が始まっていて、届いたかが分からない。保留の一覧で確かめてもらう
        // unconfirmed: 送り終えたが、項目の ID をまだ受け取っておらず取り下げられない
        unhide();
        setNote(result === "held" ? "screens.organizerChat.states.withdrawHeld" : "screens.organizerChat.states.withdrawUnconfirmed");
        reload();
      }
      return;
    }
    const outcome = await writer.submit(WITHDRAW, {}, { ids: { message_id: row.message_id, organizer_id: organizerId } });
    if (outcome.kind === "queued") void afterQueued();
    else if (outcome.kind === "confirmed") reload();
    else {
      // 取り下げられなかった項目は元に戻し、理由を出す
      unhide();
      setNote(outcome.kind === "rejected" ? reasonKey(outcome.reason) : outcome.kind === "offline" ? "common.needsConnection" : "screens.organizerChat.states.withdrawFailed");
      reload();
    }
  };

  const rows: ShownRow[] = read.kind === "rows" || read.kind === "empty" ? read.value : read.kind === "offline" ? (read.value ?? []) : [];
  const tags = new Set(rows.map((r) => r.answer_tag));
  const shown = [
    ...rows,
    ...local
      .filter((l) => !tags.has(l.answerTag))
      .map(
        (l): ShownRow => ({
          message_id: null,
          answer_tag: l.answerTag,
          organizer_id: organizerId,
          project_id: organizer.project_id,
          kind: l.kind,
          body: l.body,
          author_name: null,
          created_at: l.at,
          delivered_at: null,
          withdrawn_at: null,
          withdraws: null,
          sprint_id: null,
          approval_id: null,
          question_id: null,
          state_change: null,
          stop_reason: null,
        }),
      ),
  ].filter((r) => r.withdrawn_at === null && !hidden.has(r.message_id ?? r.answer_tag ?? ""));

  return (
    <section className="nd-chat" aria-label={t("screens.organizerChat.items.flow")}>
      {read.kind === "loading" ? <Loading /> : null}
      {read.kind === "error" ? <ErrorNotice code="unavailable" onRetry={reload} /> : null}
      {read.kind === "rows" && read.failedAt !== null ? (
        <p className="nd-note" role="status">
          {t("offline.reloadFailed", { time: formatDateTime(new Date(read.failedAt).toISOString(), { locale, timeZone }) })}
        </p>
      ) : null}
      <ol className="nd-chat-flow" data-state={read.kind === "loading" ? undefined : "messages"}>
        {shown.map((row) => (
          <Item key={row.message_id ?? row.answer_tag} row={row} canWithdraw={creator && !ended} onWithdraw={(r) => void withdraw(r)} />
        ))}
      </ol>
      {note === null ? null : (
        <p className="nd-note" role="status">
          {t(note)}
        </p>
      )}
      {ended ? null : creator ? <Composer onSend={send} /> : <p className="nd-note" data-composer="creator-only">{t("screens.organizerChat.states.creatorOnly")}</p>}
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
    </section>
  );
}

import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link, useLocation, useNavigate } from "react-router";
import { STATE_TARGET } from "../app/device-view.ts";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible } from "../ui/collapsible.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { Conversation, type OrganizerRow } from "./conversation.tsx";
import { LocalMachinesSection } from "./local/local-machines.tsx";
import { ReasonField } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useScreenRead } from "./shared/read.ts";
import { ReloadFailedNotice } from "./shared/reload-failed.tsx";
import { PLACE_KEYS } from "./shared/sprint-keys.ts";
import { useWriter } from "./shared/use-writer.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";
import type { UnconfirmedWrite, WriteOutcome } from "./shared/write.ts";

// R2 オーガナイザーの一覧と、PC とタブレットの幅の右の段の会話（screens.md の「オーガナイザー（一覧と会話）」）

// 終わったものを畳んで出す期間（screens.md の「一覧: 終わったもの」）
const ENDED_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

type ProjectRow = ListRow<"projects.list">;
type TeamRow = ListRow<"teams.list">;

export type OrganizerSections = { stopped: OrganizerRow[]; running: OrganizerRow[]; ended: OrganizerRow[] };

const lastAt = (o: OrganizerRow) => (o.last_message === null ? 0 : Date.parse(o.last_message.at));
const byLastDesc = (a: OrganizerRow, b: OrganizerRow) => lastAt(b) - lastAt(a);

/** 一覧を区画に分ける。止まったものと動いているものは最後の項目の新しい順、終わったものは 7 日以内のものを終わった新しい順 @internal */
export function sectionsOf(rows: readonly OrganizerRow[], now: number): OrganizerSections {
  const endedAt = (o: OrganizerRow) => (o.ended_at === null ? Number.NaN : Date.parse(o.ended_at));
  return {
    stopped: rows.filter((o) => o.state === "stopped").sort(byLastDesc),
    running: rows.filter((o) => o.state === "active" || o.state === "paused").sort(byLastDesc),
    ended: rows
      .filter((o) => o.state === "ended" && now - endedAt(o) <= ENDED_WITHIN_MS)
      .sort((a, b) => endedAt(b) - endedAt(a)),
  };
}

type BadgeSpec = { tone: "stopped" | "running" | "waiting" | "neutral" | "done"; key: MessageKey };

/** 状態のバッジ。active は処理中の項目があれば応答中、無ければ入力待ち @internal */
export function badgeOf(o: Pick<OrganizerRow, "state" | "inflight_message_id">): BadgeSpec {
  switch (o.state) {
    case "stopped":
      return { tone: "stopped", key: "screens.organizers.states.stopped" };
    case "paused":
      return { tone: "neutral", key: "screens.organizers.states.paused" };
    case "ended":
      return { tone: "done", key: "screens.organizers.states.ended" };
    default:
      return o.inflight_message_id === null
        ? { tone: "waiting", key: "screens.organizers.states.waiting" }
        : { tone: "running", key: "screens.organizers.states.responding" };
  }
}

function OrganizerBadge({ organizer }: { organizer: Pick<OrganizerRow, "state" | "inflight_message_id"> }) {
  const badge = badgeOf(organizer);
  return <StatusBadge tone={badge.tone} labelKey={badge.key} />;
}

// ---- 会話の見出し（R15 と、R2 の右の段） ----

type StopReason = NonNullable<OrganizerRow["stop_reason"]>;

// 止まった理由ごとの手。resume は再開するを出すか、to は理由を解く設定の画面（screens.md の「止まった」の行）。
// creator_lost_access は再開できず終えるだけ、machine_offline はマシンが戻ると自動で戻る（docs/design/organizer.md の「単位と状態」）
const STOP_ACTIONS: Record<StopReason, { resume: boolean; to: "R11" | "R12" | null }> = {
  delegation_ended: { resume: true, to: null },
  creator_lost_access: { resume: false, to: null },
  project_transferred: { resume: true, to: null },
  usage_limit: { resume: true, to: "R12" },
  organizer_limit: { resume: true, to: null },
  start_failed: { resume: true, to: "R11" },
  machine_offline: { resume: false, to: "R11" },
};
const STOP_LINK_KEYS: Record<"R11" | "R12", MessageKey> = {
  R11: "screens.organizerChat.actions.execution",
  R12: "screens.organizerChat.actions.usage",
};

const CLOSE = "organizers.close";
const RESUME = "organizers.resume";
type HeadNote = { key: MessageKey; alert: boolean };

export type OrganizerHeadProps = {
  client: RouteClient<"R2"> | RouteClient<"R15">;
  io: ScreenIo;
  self: string | null;
  organizer: OrganizerRow;
  // プロジェクトの今の割り当て先のチーム。読めなければ null で、設定の画面への手を出さない
  teamId: string | null;
  returnTo: string;
  // 終えた・再開した・拒まれた後に、開いたオーガナイザーを読み直す
  onChanged: () => void;
};

/** 会話の見出し。状態のバッジ・実行の場所・止まった理由と理由に応じた手・承認待ちの件数・立てた人の終える／再開する */
export function OrganizerHead({ client: anyClient, io, self, organizer, teamId, returnTo, onChanged }: OrganizerHeadProps) {
  const { t } = useI18n();
  // R2 と R15 の表はどちらも終える・再開するを持つので、R15 のクライアントの型で呼ぶ
  const client = anyClient as RouteClient<"R15">;
  const writer = useWriter(client, io, { returnTo, routeProjectId: organizer.project_id });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<HeadNote | null>(null);
  const [closing, setClosing] = useState(false);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const online = io.online();
  const mine = self !== null && organizer.created_by === self;
  const stopped = organizer.state === "stopped" && organizer.stop_reason !== null ? STOP_ACTIONS[organizer.stop_reason] : null;

  // 結果を出し、確定・拒否・結果の分からない件は開いたオーガナイザーを読み直す
  const settle = (outcome: WriteOutcome, done: MessageKey) => {
    switch (outcome.kind) {
      case "confirmed":
        setNote({ key: done, alert: false });
        break;
      case "rejected":
        setNote({ key: reasonKey(outcome.reason), alert: true });
        break;
      case "unconfirmed":
        setNote({ key: "screens.decision.states.resultUnknown", alert: false });
        break;
      case "resume":
        setNote({ key: "write.resume.note", alert: false });
        return;
      case "busy":
        setNote({ key: "write.busy", alert: false });
        return;
      case "offline":
        setNote({ key: "common.needsConnection", alert: false });
        return;
      case "aborted":
        return;
      default:
        setNote({ key: "screens.organizerChat.states.changeFailed", alert: true });
        return;
    }
    onChanged();
  };
  const run = async (op: typeof CLOSE | typeof RESUME, values: unknown, done: MessageKey) => {
    setBusy(true);
    setNote(null);
    try {
      const ctx = { ids: { organizer_id: organizer.organizer_id }, check: { version: organizer.version } };
      settle(await writer.submit(op, values, ctx), done);
    } catch {
      setNote({ key: "screens.organizerChat.states.changeFailed", alert: true });
    } finally {
      setBusy(false);
    }
  };
  const confirmClose = () => {
    const values = reason === "" ? {} : { reason };
    const invalid = fieldErrorsOf(checkFields(CLOSE, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setClosing(false);
    void run(CLOSE, values, "screens.organizerChat.states.closed");
  };

  return (
    <section className="nd-chat-head" data-organizer-head="">
      <p>
        <OrganizerBadge organizer={organizer} />
        <span className="nd-note">
          {t("screens.organizerChat.items.place")}: {t(PLACE_KEYS[organizer.place])}
        </span>
        {organizer.waiting_count > 0 ? (
          <Link to={generatePath(routePath("R16"))}>{t("screens.organizerChat.items.waiting", { count: organizer.waiting_count })}</Link>
        ) : null}
      </p>
      {stopped === null || organizer.stop_reason === null ? null : (
        <p>
          <span className="nd-note">{t(reasonKey(organizer.stop_reason))}</span>
          {stopped.to === null || teamId === null ? null : (
            <Link data-stop-action="" to={generatePath(routePath(stopped.to), { teamId })}>
              {t(STOP_LINK_KEYS[stopped.to])}
            </Link>
          )}
        </p>
      )}
      {mine && organizer.state !== "ended" ? (
        <p>
          {stopped?.resume === true ? (
            <Button variant="primary" needsConnection={!online} disabled={busy} onClick={() => void run(RESUME, undefined, "screens.organizerChat.states.resumed")}>
              {t("screens.organizerChat.actions.resume")}
            </Button>
          ) : null}
          <Button needsConnection={!online} disabled={busy} onClick={() => setClosing(true)}>
            {t("screens.organizerChat.actions.close")}
          </Button>
        </p>
      ) : null}
      {note === null ? null : (
        <p className="nd-note" role={note.alert ? "alert" : "status"}>
          {t(note.key)}
        </p>
      )}
      <ConfirmDialog
        open={closing}
        title={t("screens.organizerChat.close.title")}
        body={t("screens.organizerChat.close.body")}
        confirmLabel={t("screens.organizerChat.actions.close")}
        onConfirm={confirmClose}
        onClose={() => setClosing(false)}
      >
        <ReasonField
          id={`nd-organizer-close-reason-${organizer.organizer_id}`}
          label={t("fields.organizers_close.reason.label")}
          value={reason}
          onChange={setReason}
          errorKey={errors["reason"]}
        />
      </ConfirmDialog>
    </section>
  );
}

const chatPath = (o: Pick<OrganizerRow, "project_id" | "organizer_id">) =>
  generatePath(routePath("R15"), { projectId: o.project_id, organizerId: o.organizer_id });

function Row({ organizer, project }: { organizer: OrganizerRow; project: string | undefined }) {
  const { t } = useI18n();
  const ended = organizer.state === "ended";
  return (
    <li className="nd-organizer" data-organizer={organizer.organizer_id} data-organizer-state={organizer.state}>
      <Link to={chatPath(organizer)}>{organizer.title}</Link>
      {project === undefined ? null : <span className="nd-note">{project}</span>}
      {ended ? (
        organizer.ended_at === null ? null : (
          <span className="nd-note">
            {t("screens.organizers.items.endedAt")} <TimeText iso={organizer.ended_at} mode="relative" />
          </span>
        )
      ) : (
        <>
          <OrganizerBadge organizer={organizer} />
          {organizer.state === "stopped" && organizer.stop_reason !== null ? (
            <span className="nd-note">{t(reasonKey(organizer.stop_reason))}</span>
          ) : null}
          {organizer.last_message === null ? null : (
            <span className="nd-note">
              {organizer.last_message.summary} <TimeText iso={organizer.last_message.at} mode="relative" />
            </span>
          )}
          {organizer.waiting_count > 0 ? (
            <span className="nd-note">{t("screens.organizers.items.waiting", { count: organizer.waiting_count })}</span>
          ) : null}
        </>
      )}
    </li>
  );
}

function CreateForm({ projects, onCreate, onCancel }: { projects: readonly ProjectRow[]; onCreate: (v: { project_id: string; title: string }) => Promise<MessageKey | null>; onCancel: () => void }) {
  const { t } = useI18n();
  const [projectId, setProjectId] = useState(projects[0]?.project_id ?? "");
  const [title, setTitle] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [note, setNote] = useState<MessageKey | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const values = { project_id: projectId, title };
    const invalid = fieldErrorsOf(checkFields("organizers.create", values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setNote(await onCreate(values));
  };
  return (
    <form className="nd-form" onSubmit={(event) => void submit(event)} noValidate aria-label={t("screens.organizers.actions.create")}>
      <SelectField
        label={t("fields.organizers_create.project_id.label")}
        value={projectId}
        options={projects.map((p) => ({ value: p.project_id, label: p.name }))}
        onChange={setProjectId}
      />
      <TextField label={t("fields.organizers_create.title.label")} value={title} onChange={setTitle} errorKey={errors["title"]} />
      <span className="nd-button-box">
        <button type="submit" className="nd-button" data-variant="primary">
          {t("screens.organizers.actions.create")}
        </button>
      </span>
      <Button onClick={onCancel}>{t("common.cancel")}</Button>
      {note === null ? null : (
        <p className="nd-note" role="status">
          {t(note)}
        </p>
      )}
    </form>
  );
}

// 立てる先のプロジェクトが無いときの案内。持ち主にはプロジェクトを作る先を、ほかの人には持ち主に頼むことを出す
function NoProject({ teams }: { teams: readonly TeamRow[] }) {
  const { t } = useI18n();
  const owned = teams.filter((team) => team.my_role === "owner");
  if (owned.length === 0) return <p>{t("screens.organizers.empty.askOwner")}</p>;
  return (
    <>
      <p>{t("screens.organizers.empty.createProject")}</p>
      {owned.map((team) => (
        <Link key={team.team_id} className="nd-link-block" to={generatePath(routePath("R10"), { teamId: team.team_id })}>
          {t("screens.organizers.empty.createProjectIn", { team: team.name })}
        </Link>
      ))}
    </>
  );
}

// 端末のキャッシュにある、最後に開いた会話（R15）のオーガナイザーの ID。読めない間と無いときは null
function useLastConversation(device: RouteScreenProps<"R2">["io"]["device"]): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    void device.readSnapshot("last-conversation", STATE_TARGET).then(
      (found) => {
        const value = found.kind === "value" ? (found.value as { organizer_id?: unknown } | null) : null;
        if (alive && typeof value?.organizer_id === "string") setId(value.organizer_id);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [device]);
  return id;
}

export function OrganizersScreen({ client, io, self, frame }: RouteScreenProps<"R2">) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const spec = useMemo(
    () => ({
      reads: [
        { op: "organizers.list" as const, item: {}, pages: "all" as const },
        { op: "projects.list" as const, item: {}, pages: "all" as const },
        { op: "teams.list" as const, item: {}, pages: "all" as const },
      ] as const,
      snapshot: { kind: "organizers" as const, targetId: "list" },
      offline: "readable" as const,
      returnTo: "/",
      select: (parts: Readonly<Record<string, unknown>>) => ({
        organizers: (parts["organizers.list"] ?? []) as OrganizerRow[],
        // 読めていないときは null。0 件の案内と取り違えない
        projects: (parts["projects.list"] ?? null) as ProjectRow[] | null,
        teams: (parts["teams.list"] ?? []) as TeamRow[],
      }),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  // 右の段に出した会話。読み直しで並びが替わっても、入力中の会話を入れ替えない
  const pinned = useRef<string | undefined>(undefined);
  const writer = useWriter(client, io, { returnTo: "/" });
  const online = io.online();
  const lastOpened = useLastConversation(io.device);
  // スマートフォンの幅で、最後に開いた会話の代わりに一覧を出すよう利用者が選んだ
  // 会話の「戻る」で来たときは、初めから一覧を出す
  const location = useLocation();
  const [showList, setShowList] = useState(() => (location.state as { showList?: unknown } | null)?.showList === true);

  // 照合できない間の印があるときは、確認のダイアログの後に新しいキーで立てる
  const [blind, setBlind] = useState<{ values: { project_id: string; title: string }; done: (k: MessageKey | null) => void } | null>(null);

  const create = async (values: { project_id: string; title: string }): Promise<MessageKey | null> => {
    const outcome = await writer.submit("organizers.create", values, { ids: {} });
    if (outcome.kind === "confirm-first") return new Promise((resolve) => setBlind({ values, done: resolve }));
    return created(outcome);
  };

  const createAnew = async () => {
    if (blind === null) return;
    setBlind(null);
    blind.done(created(await writer.startAnew({ op: "organizers.create", values: blind.values, ctx: { ids: {} } })));
  };

  // 結果を確かめられていない「立てる」の記録。残っている間は、どの「立てる」も同じ記録を返すので、
  // 「確かめ直す」と「新しく立てる」（確認のダイアログの後）を出す
  const [left, setLeft] = useState<UnconfirmedWrite | null>(null);
  const [leftNote, setLeftNote] = useState<MessageKey | null>(null);
  const [anewOpen, setAnewOpen] = useState(false);
  const recheckLeft = async () => {
    if (left === null) return;
    setLeftNote(null);
    setLeftNote(created(await writer.recheck(left)));
  };
  const startLeftAnew = async () => {
    setAnewOpen(false);
    if (left === null) return;
    setLeftNote(null);
    setLeftNote(created(await writer.startAnew(left)));
  };

  const created = (outcome: WriteOutcome): MessageKey | null => {
    if (outcome.kind === "resume") {
      setLeft(outcome.pending);
      return "write.resume.note";
    }
    if (outcome.kind === "unconfirmed") {
      // 立ったかどうかが分からない。一覧を読み直し、記録が残っていれば確かめ直せるようにする
      read.reload();
      setLeft(outcome.row === "not_confirmed" ? null : outcome.pending);
      return "screens.organizers.states.createUnconfirmed";
    }
    if (outcome.kind === "busy") return "write.busy";
    setLeft(null);
    if (outcome.kind === "confirmed") {
      const made = outcome.item as Partial<OrganizerRow>;
      if (typeof made.organizer_id === "string" && typeof made.project_id === "string") {
        navigate(chatPath({ organizer_id: made.organizer_id, project_id: made.project_id }));
        return null;
      }
      read.reload();
      setCreating(false);
      return null;
    }
    if (outcome.kind === "rejected") return reasonKey(outcome.reason);
    if (outcome.kind === "offline") return "common.needsConnection";
    if (outcome.kind === "aborted") return null;
    return "screens.organizers.states.createFailed";
  };

  const value = read.kind === "rows" || read.kind === "empty" ? read.value : read.kind === "offline" ? read.value : null;
  const projects = value?.projects ?? [];
  const noProject = value?.projects?.length === 0;
  const createButton = (
    <Button variant="primary" needsConnection={!online} onClick={() => setCreating(true)}>
      {t("screens.organizers.actions.create")}
    </Button>
  );

  // 手元のマシンは、サービスのオーガナイザーの一覧の前に置く（一覧の読み込み中はまだ置かず、読み出しを 2 度始めない）
  const local = <LocalMachinesSection client={client} io={io} />;
  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (value === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (value.organizers.length === 0) {
    body = (
      <>
        {local}
        <section className="nd-empty" data-state="empty">
          <p>{t("screens.organizers.empty.title")}</p>
          {/* プロジェクトが 0 なら立てる先が無いので、ボタンを押せなくして案内を出す */}
          {noProject ? (
            <>
              <Button variant="primary" disabled>
                {t("screens.organizers.actions.create")}
              </Button>
              <NoProject teams={value.teams} />
            </>
          ) : (
            createButton
          )}
        </section>
      </>
    );
  } else {
    const names = new Map(projects.map((p) => [p.project_id, p.name]));
    // 「7 日以内」は画面の口の時計で決める（ダミーの mode では、見本の日時と同じ基準のダミーの時計）
    const sections = sectionsOf(value.organizers, io.clock.epochMs());
    const list = (rows: OrganizerRow[]) => (
      <ul className="nd-organizer-list">
        {rows.map((o) => (
          <Row key={o.organizer_id} organizer={o} project={names.get(o.project_id)} />
        ))}
      </ul>
    );
    const shown = [...sections.stopped, ...sections.running, ...sections.ended];
    // 最後に開いた会話が今も一覧にあればその会話を出す。無ければ、PC とタブレットの幅では先頭の会話を右の段に出し、
    // スマートフォンの幅では一覧だけを出す（screens.md の R2）
    const last = lastOpened === null ? undefined : shown.find((o) => o.organizer_id === lastOpened);
    const selected = last ?? shown.find((o) => o.organizer_id === pinned.current) ?? shown[0];
    pinned.current = selected?.organizer_id;
    const opened = last !== undefined && !showList;
    body = (
      <div className="nd-organizers" data-state="rows" data-opened={opened ? "" : undefined}>
        <div className="nd-organizers-list">
          {local}
          {sections.stopped.length === 0 ? null : (
            <section aria-label={t("screens.organizers.items.stopped")} data-section="stopped">
              <h2>{t("screens.organizers.items.stopped")}</h2>
              {list(sections.stopped)}
            </section>
          )}
          {sections.running.length === 0 ? null : (
            <section aria-label={t("screens.organizers.items.running")} data-section="running">
              <h2>{t("screens.organizers.items.running")}</h2>
              {list(sections.running)}
            </section>
          )}
          {sections.ended.length === 0 ? null : (
            <div data-section="ended">
              <Collapsible heading={t("screens.organizers.items.ended", { count: sections.ended.length })}>{list(sections.ended)}</Collapsible>
            </div>
          )}
        </div>
        {selected === undefined ? null : (
          <div className="nd-organizers-chat" data-chat={selected.organizer_id}>
            {opened ? (
              <p className="nd-organizers-back">
                <Button onClick={() => setShowList(true)}>{t("screens.organizers.actions.showList")}</Button>
              </p>
            ) : null}
            <h2>{selected.title}</h2>
            <OrganizerHead
              key={`head-${selected.organizer_id}`}
              client={client}
              io={io}
              self={self}
              organizer={selected}
              teamId={frame.projectTeams?.get(selected.project_id) ?? null}
              returnTo="/"
              onChanged={read.reload}
            />
            <Conversation key={selected.organizer_id} route="R2" client={client} io={io} self={self} organizer={selected} returnTo="/" />
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.organizers.title")} action={value !== null && value.organizers.length > 0 && !noProject ? createButton : undefined} />
      {creating ? <CreateForm projects={projects} onCreate={create} onCancel={() => setCreating(false)} /> : null}
      {left === null ? null : (
        <section className="nd-form" data-state="unconfirmed">
          <Button needsConnection={!online} onClick={() => void recheckLeft()}>
            {t("write.resume.recheck")}
          </Button>
          <Button needsConnection={!online} onClick={() => setAnewOpen(true)}>
            {t("screens.organizers.actions.createAnew")}
          </Button>
        </section>
      )}
      {leftNote === null ? null : (
        <p className="nd-note" role="status">
          {t(leftNote)}
        </p>
      )}
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {body}
      <ConfirmDialog
        open={blind !== null}
        title={t("write.blind.title")}
        body={t("write.blind.body")}
        confirmLabel={t("write.blind.action")}
        onConfirm={() => void createAnew()}
        onClose={() => {
          blind?.done(null);
          setBlind(null);
        }}
      />
      <ConfirmDialog
        open={anewOpen}
        title={t("write.resume.title")}
        body={t("write.resume.body")}
        confirmLabel={t("screens.organizers.actions.createAnew")}
        onConfirm={() => void startLeftAnew()}
        onClose={() => setAnewOpen(false)}
      />
    </>
  );
}

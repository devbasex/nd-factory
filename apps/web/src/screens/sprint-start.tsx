import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { useCallback, useEffect, useMemo, useState } from "react";
import { generatePath, Link, useLocation, useNavigate } from "react-router";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { MoneyText } from "../ui/money-text.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import { checkFields, type FieldErrors } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useWriter } from "./shared/use-writer.ts";
import type { SubmitContext, UnconfirmedWrite, WriteOutcome, Writer } from "./shared/write.ts";
import { INFERENCE_KEYS, minorDigitsOf, PLACE_KEYS } from "./sprint-detail.tsx";

// R4 スプリントを始める。課題の候補から 20 件までを選び、レーンの計画・実行の場所・使える量を見て始める
// （screens.md の「スプリントを始める」）。始めるはつながってから押す操作で、確定すると R5 へ移る

type Candidate = ListRow<"issue_candidates.list">;
type UsageOp = Extract<(typeof OPERATIONS)[number], { name: "usage.get" }>;
type Usage = Extract<ResultOf<UsageOp>, { ok: true }>["item"];
type SettingsOp = Extract<(typeof OPERATIONS)[number], { name: "execution_settings.get" }>;
type Settings = Extract<ResultOf<SettingsOp>, { ok: true }>["item"];

const START = "sprints.create";
const FILTER = "issue_candidates.list";

// 使える量の判定の理由。R12 へのリンクを添える（screens.md の「スプリントを始める」の上限 E16）
const CAP_REASONS: ReadonlySet<string> = new Set(["monthly_cap_reached", "place_not_allowed", "inference_not_allowed", "currency_mismatch"]);

// リポジトリごとの見出しの並び。リポジトリは候補に初めて出た順、その中は NDF の棚卸しの順位の順、順位が無ければ GitHub の更新の新しい順
/** @internal */
export function groupCandidates(rows: readonly Candidate[]): { repository: string; rows: Candidate[] }[] {
  const groups = new Map<string, Candidate[]>();
  for (const row of rows) groups.set(row.repository, [...(groups.get(row.repository) ?? []), row]);
  const order = (a: Candidate, b: Candidate) => {
    if (a.rank !== null && b.rank !== null) return a.rank - b.rank;
    if (a.rank !== null) return -1;
    if (b.rank !== null) return 1;
    return Date.parse(b.updated_at) - Date.parse(a.updated_at);
  };
  return [...groups].map(([repository, list]) => ({ repository, rows: [...list].sort(order) }));
}

// 選んだ課題のリポジトリごとのレーン。並びは選んだ課題に初めて出た順
const repositoryOf = (issue: string) => issue.slice(0, issue.lastIndexOf("#"));
/** @internal */
export function lanesOf(issues: readonly string[]): string[] {
  return [...new Set(issues.map(repositoryOf))];
}

// after の先をたどって lane に戻るか（輪になる順は付けられない）
/** @internal */
export function makesCycle(after: Readonly<Record<string, string>>, lane: string, before: string): boolean {
  const seen = new Set<string>();
  for (let at: string | undefined = before; at !== undefined && at !== ""; at = after[at]) {
    if (at === lane) return true;
    if (seen.has(at)) return false;
    seen.add(at);
  }
  return false;
}

const matches = (row: Candidate, query: string) => {
  const q = query.trim().toLowerCase();
  return q === "" || row.title.toLowerCase().includes(q) || row.issue.toLowerCase().includes(q) || `#${row.number}`.includes(q);
};

type Note = { key: MessageKey; alert: boolean };

type StartValues = { issues: string[]; lanes?: { repository: string; after: string[] }[] };

// 始めるの確定。直に送り、結果の分からない開始は残った件の「確かめ直す」を主の操作にする。
// 新しいキーで送るのは「別のスプリントとして始める」（確認のダイアログの後の startAnew）だけ
type Start = {
  submit(values: StartValues): void;
  busy: boolean;
  note: Note | null;
  rejected: string | null;
  left: UnconfirmedWrite | null;
  recheck(): void;
  anew(): void;
  // 照合できない間の印で止めた押下。確認のダイアログを通してから新しいキーで送る
  blind: StartValues | null;
  sendBlind(): void;
  dropBlind(): void;
};

function useStart(client: RouteClient<"R4">, io: ScreenIo, projectId: string, returnTo: string): Start {
  const writer: Writer<"R4"> = useWriter(client, io, { returnTo, routeProjectId: projectId });
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [rejected, setRejected] = useState<string | null>(null);
  const [left, setLeft] = useState<UnconfirmedWrite | null>(null);
  const [blind, setBlind] = useState<StartValues | null>(null);
  const onChecking = useCallback(() => setNote({ key: "screens.decision.states.checking", alert: false }), []);
  const ctx: SubmitContext = { ids: { project_id: projectId }, onChecking };

  const settle = (outcome: WriteOutcome, values: StartValues | null) => {
    setRejected(null);
    switch (outcome.kind) {
      case "confirmed": {
        setLeft(null);
        // 確定の item は要素の成功の結果（{ ok, item }）で、始めたスプリントはその item にある
        const made = outcome.item["item"];
        const sprintId = typeof made === "object" && made !== null ? (made as Record<string, unknown>)["sprint_id"] : undefined;
        if (typeof sprintId === "string") {
          navigate(generatePath(routePath("R5"), { projectId, sprintId }), { state: { started: true } });
          return;
        }
        setNote({ key: "screens.sprintStart.states.failed", alert: true });
        return;
      }
      case "rejected":
        setLeft(null);
        setRejected(outcome.reason);
        setNote({ key: reasonKey(outcome.reason), alert: true });
        return;
      case "unconfirmed":
        // 開始は同じ課題のスプリントを今回の送信に結び付けられないので、確定していないと分かるまで残った件を確かめ直す
        if (outcome.row === "not_confirmed") {
          setLeft(null);
          setNote({ key: "screens.decision.states.notConfirmed", alert: false });
          return;
        }
        setLeft(outcome.pending);
        setNote({ key: "screens.decision.states.unconfirmed", alert: false });
        return;
      case "resume":
        setLeft(outcome.pending);
        setNote({ key: "write.resume.note", alert: false });
        return;
      case "confirm-first":
        setBlind(values);
        setNote(null);
        return;
      case "busy":
        setNote({ key: "write.busy", alert: false });
        return;
      case "offline":
        setNote({ key: "common.needsConnection", alert: false });
        return;
      case "aborted":
        setNote(null);
        return;
      default:
        setNote({ key: "screens.sprintStart.states.failed", alert: true });
    }
  };

  const run = async (send: () => Promise<WriteOutcome>, values: StartValues | null) => {
    setBusy(true);
    setNote(null);
    try {
      settle(await send(), values);
    } catch {
      setNote({ key: "screens.sprintStart.states.failed", alert: true });
    } finally {
      setBusy(false);
    }
  };

  return {
    submit: (values) => void run(() => writer.submit(START, values, ctx), values),
    busy,
    note,
    rejected,
    left,
    recheck: () => {
      if (left !== null) void run(() => writer.recheck(left), null);
    },
    anew: () => {
      if (left !== null) void run(() => writer.startAnew(left), null);
    },
    blind,
    sendBlind: () => {
      if (blind === null) return;
      const values = blind;
      setBlind(null);
      void run(() => writer.startAnew({ op: START, values, ctx }), null);
    },
    dropBlind: () => setBlind(null),
  };
}

const major = (amountMinor: number, currency: string) => amountMinor / 10 ** minorDigitsOf(currency);

function UsageSection({ usage, unread, settings }: { usage: Usage | null; unread: boolean; settings: Settings | null }) {
  const { t } = useI18n();
  const usageValue =
    usage === null ? (
      t(unread ? "screens.sprintStart.items.unread" : "common.loading")
    ) : (
      <>
        <MoneyText amount={major(usage.used.amount_minor, usage.used.currency)} currency={usage.used.currency} />
        {" / "}
        {usage.cap === null ? (
          t("screens.sprintStart.items.noCap")
        ) : (
          <MoneyText amount={major(usage.cap.amount_minor, usage.cap.currency)} currency={usage.cap.currency} />
        )}
      </>
    );
  return (
    <section aria-label={t("screens.sprintStart.sections.usage")} data-section="usage">
      <h2>{t("screens.sprintStart.sections.usage")}</h2>
      <DetailList
        items={[
          {
            name: t("screens.sprintDetail.items.place"),
            value: settings === null ? t("screens.sprintStart.items.unread") : t(PLACE_KEYS[settings.place]),
          },
          {
            name: t("screens.sprintDetail.items.inference"),
            value: settings === null ? t("screens.sprintStart.items.unread") : t(INFERENCE_KEYS[settings.inference]),
          },
          { name: t("screens.sprintStart.items.usage"), value: usageValue },
        ]}
      />
    </section>
  );
}

// 使える量の判定の理由と、R12 へのリンク。チームが分からなければリンクを出さない
function CapReason({ reason, teamId }: { reason: string; teamId: string | null }) {
  const { t } = useI18n();
  return (
    <div data-cap="">
      <p className="nd-error" role="alert">
        {t(reasonKey(reason))}
      </p>
      {teamId === null ? null : (
        <p>
          <Link className="nd-link-block" to={generatePath(routePath("R12"), { teamId })}>
            {t("screens.sprintStart.actions.openUsage")}
          </Link>
        </p>
      )}
    </div>
  );
}

function CandidateList({
  candidates,
  selected,
  onToggle,
  query,
}: {
  candidates: readonly Candidate[];
  selected: readonly string[];
  onToggle: (issue: string, on: boolean) => void;
  query: string;
}) {
  const { t } = useI18n();
  const groups = groupCandidates(candidates.filter((c) => matches(c, query)));
  return (
    <section aria-label={t("fields.sprints_create.issues.label")} data-section="candidates">
      {groups.length === 0 ? <p>{t("screens.sprintStart.empty.filtered")}</p> : null}
      {groups.map((g) => (
        <fieldset key={g.repository} className="nd-choices" data-repository={g.repository}>
          <legend>{g.repository}</legend>
          {g.rows.map((c) => (
            <label key={c.issue} className="nd-choice" data-candidate={c.issue}>
              <input type="checkbox" value={c.issue} checked={selected.includes(c.issue)} onChange={(event) => onToggle(c.issue, event.target.checked)} />
              <span>
                #{c.number} {c.title}
              </span>
            </label>
          ))}
        </fieldset>
      ))}
    </section>
  );
}

function LanePlan({ lanes, after, onAfter }: { lanes: readonly string[]; after: Readonly<Record<string, string>>; onAfter: (lane: string, before: string) => void }) {
  const { t } = useI18n();
  return (
    <section aria-label={t("screens.sprintStart.sections.lanes")} data-section="lanes">
      <h2>{t("screens.sprintStart.sections.lanes")}</h2>
      {lanes.length === 0 ? (
        <p>{t("screens.sprintStart.empty.lanes")}</p>
      ) : (
        <ul className="nd-queue">
          {lanes.map((lane) => {
            const id = `nd-lane-after-${lane.replace(/[^a-z0-9]/gi, "-")}`;
            const options = lanes.filter((other) => other !== lane && !makesCycle(after, lane, other));
            return (
              <li key={lane} className="nd-queue-row" data-lane={lane}>
                <span>{lane}</span>
                <span className="nd-field">
                  <label htmlFor={id}>{t("screens.sprintStart.items.after")}</label>
                  <select id={id} value={after[lane] ?? ""} onChange={(event) => onAfter(lane, event.target.value)}>
                    <option value="">{t("screens.sprintStart.items.parallel")}</option>
                    {options.map((other) => (
                      <option key={other} value={other}>
                        {other}
                      </option>
                    ))}
                  </select>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// チームの使える量と実行の場所の読み出しの値。読めた値が無ければ null
type TeamView = { usage: Usage | null; usageUnread: boolean; settings: Settings | null };
const TEAM_LOADING: TeamView = { usage: null, usageUnread: false, settings: null };
const TEAM_UNREAD: TeamView = { usage: null, usageUnread: true, settings: null };

// チームの ID で指す読み出し（usage.get・execution_settings.get）。認可はチームの席で判定する（docs/design/api.md の「判定の決まり」）。
// チームが決まってから置き、チームが替われば作り直す。何も描かず、読めた値を onChange で返す
function TeamReads({
  teamId,
  client,
  io,
  returnTo,
  onChange,
}: {
  teamId: string;
  client: RouteClient<"R4">;
  io: ScreenIo;
  returnTo: string;
  onChange: (view: TeamView, teamId: string) => void;
}) {
  const usageSpec = useMemo(
    (): ReadSpec<"R4", Usage | null> => ({
      reads: [{ op: "usage.get", item: { team_id: teamId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["usage.get"] ?? null) as Usage | null,
    }),
    [teamId, returnTo],
  );
  const settingsSpec = useMemo(
    (): ReadSpec<"R4", Settings | null> => ({
      reads: [{ op: "execution_settings.get", item: { team_id: teamId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["execution_settings.get"] ?? null) as Settings | null,
    }),
    [teamId, returnTo],
  );
  const usageRead = useScreenRead(usageSpec, client, io);
  const settingsRead = useScreenRead(settingsSpec, client, io);
  const usage = usageRead.kind === "rows" ? usageRead.value : null;
  const settings = settingsRead.kind === "rows" ? settingsRead.value : null;
  const usageUnread = usageRead.kind === "error" || usageRead.kind === "notFound";
  useEffect(() => onChange({ usage, usageUnread, settings }, teamId), [usage, usageUnread, settings, onChange, teamId]);
  return null;
}

export function SprintStartScreen({ client, io, frame, params }: RouteScreenProps<"R4">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const projectId = params["projectId"] ?? "";
  const online = io.online();

  // 課題の候補・使える量・実行の場所は、どれもその場で読む（オフラインでは読めない）
  const candidatesSpec = useMemo(
    (): ReadSpec<"R4", Candidate[]> => ({
      reads: [{ op: "issue_candidates.list", item: { project_id: projectId }, pages: "all" }],
      projectId,
      offline: "unreadable",
      returnTo,
      // ダミーは行を絞らないので、このプロジェクトの行だけを出す
      select: (parts) => ((parts["issue_candidates.list"] ?? []) as Candidate[]).filter((c) => c.project_id === projectId),
    }),
    [projectId, returnTo],
  );
  const read = useScreenRead(candidatesSpec, client, io);
  // 使える量と実行の場所は、枠の projects.list の行から決めたこのプロジェクトの今の割り当て先のチームで読む
  const teamOfProject = frame.projectTeams === null ? null : (frame.projectTeams.get(projectId) ?? null);
  // 読めた値は読んだチームと組で持ち、チームが替わった直後に前のチームの値を出さない
  const [team, setTeam] = useState<{ teamId: string; view: TeamView } | null>(null);
  const onTeam = useCallback((view: TeamView, teamId: string) => setTeam({ teamId, view }), []);
  const start = useStart(client, io, projectId, returnTo);

  const [selected, setSelected] = useState<string[]>([]);
  const [after, setAfter] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [anewOpen, setAnewOpen] = useState(false);

  // 枠の一覧を読めていて、このプロジェクトが載っていなければ、使える量と実行の場所を読めないと出す
  const shown =
    teamOfProject === null ? (frame.projectTeams === null ? TEAM_LOADING : TEAM_UNREAD) : team?.teamId === teamOfProject ? team.view : TEAM_LOADING;
  const { usage, settings } = shown;
  const lanes = lanesOf(selected);
  const blockedBy = usage?.start_blocked ?? null;
  const capReason = blockedBy ?? (start.rejected !== null && CAP_REASONS.has(start.rejected) ? start.rejected : null);

  const toggle = (issue: string, on: boolean) => {
    setSelected((list) => (on ? [...list.filter((i) => i !== issue), issue] : list.filter((i) => i !== issue)));
    setErrors({});
  };
  const changeQuery = (value: string) => {
    setQuery(value);
    const checked = value === "" ? null : checkFields(FILTER, { query: value });
    setErrors((prev) => {
      const { query: _q, ...rest } = prev;
      return checked !== null && !checked.ok && "errors" in checked && checked.errors["query"] !== undefined ? { ...rest, query: checked.errors["query"] } : rest;
    });
  };
  const changeAfter = (lane: string, before: string) => setAfter((prev) => ({ ...prev, [lane]: before }));

  const submit = () => {
    // 選び直して消えたレーンの順は送らない。順を付けたレーンだけを送り、無ければ並列にする
    const ordered = lanes.filter((lane) => (after[lane] ?? "") !== "" && lanes.includes(after[lane]!));
    const values: StartValues =
      ordered.length === 0 ? { issues: selected } : { issues: selected, lanes: ordered.map((lane) => ({ repository: lane, after: [after[lane]!] })) };
    const checked = checkFields(START, values);
    if (!checked.ok) {
      setErrors("errors" in checked ? checked.errors : {});
      return;
    }
    setErrors({});
    start.submit(values);
  };

  const candidates = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const teamId = usage?.team_id ?? teamOfProject;

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (candidates === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (candidates.length === 0) {
    body = (
      <section className="nd-empty" data-state="empty">
        <p>{t("screens.sprintStart.empty.candidates")}</p>
        <a className="nd-link-block" href="https://github.com/issues" rel="noreferrer" target="_blank">
          {t("screens.sprintStart.actions.openIssues")}
        </a>
      </section>
    );
  } else {
    const issuesError = errors["issues"];
    body = (
      <div data-state="rows">
        <TextField label={t("fields.issue_candidates_list.query.label")} value={query} onChange={changeQuery} errorKey={errors["query"]} />
        <p className="nd-note" data-selected={selected.length}>
          {t("screens.sprintStart.items.selected", { count: selected.length })}
        </p>
        <CandidateList candidates={candidates} selected={selected} onToggle={toggle} query={errors["query"] === undefined ? query : ""} />
        <LanePlan lanes={lanes} after={after} onAfter={changeAfter} />
        <UsageSection usage={usage} unread={shown.usageUnread} settings={settings} />
        {capReason === null ? null : <CapReason reason={capReason} teamId={teamId} />}
        <section data-start="">
          {issuesError === undefined ? null : (
            <p className="nd-error" role="alert" data-field-error="issues">
              {t(issuesError)}
            </p>
          )}
          {start.note === null || (start.rejected !== null && CAP_REASONS.has(start.rejected)) ? null : (
            <p className="nd-note" role={start.note.alert ? "alert" : "status"}>
              {t(start.note.key)}
            </p>
          )}
          {start.left === null ? (
            <p>
              <Button variant="primary" needsConnection={!online} disabled={start.busy || capReason !== null} onClick={submit}>
                {t("screens.sprintStart.actions.start")}
              </Button>
            </p>
          ) : (
            <div data-left="">
              <p>
                <Button variant="primary" needsConnection={!online} disabled={start.busy} onClick={start.recheck}>
                  {t("write.resume.recheck")}
                </Button>
              </p>
              <p>
                <Link className="nd-link-block" to={generatePath(routePath("R3"), { projectId })}>
                  {t("screens.sprintStart.actions.openSprints")}
                </Link>
              </p>
              <p>
                <Button needsConnection={!online} disabled={start.busy} onClick={() => setAnewOpen(true)}>
                  {t("screens.sprintStart.actions.anew")}
                </Button>
              </p>
            </div>
          )}
        </section>
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.sprintStart.title")} description={projectNameOf(frame, projectId)} />
      {teamOfProject === null ? null : <TeamReads key={teamOfProject} teamId={teamOfProject} client={client} io={io} returnTo={returnTo} onChange={onTeam} />}
      {body}
      <ConfirmDialog
        open={anewOpen}
        title={t("screens.sprintStart.anew.title")}
        body={t("screens.sprintStart.anew.body")}
        confirmLabel={t("screens.sprintStart.actions.anew")}
        onConfirm={() => {
          setAnewOpen(false);
          start.anew();
        }}
        onClose={() => setAnewOpen(false)}
      />
      <ConfirmDialog
        open={start.blind !== null}
        title={t("write.blind.title")}
        body={t("write.blind.body")}
        confirmLabel={t("write.blind.action")}
        onConfirm={start.sendBlind}
        onClose={start.dropBlind}
      />
    </>
  );
}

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
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { minorDigitsOf } from "./shared/currency.ts";
import { projectNameOf } from "./shared/decision.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { handleAuthReply, type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { PLACE_KEYS } from "./shared/sprint-keys.ts";
import { useWriter } from "./shared/use-writer.ts";
import { SprintsRetired } from "./sprints.tsx";
import type { SubmitContext, UnconfirmedWrite, WriteOutcome, Writer } from "./shared/write.ts";

// R4 スプリントを始める。課題の候補から 20 件までを選び、レーンを流す自分のマシン・レーンの計画・使える量を見て始める
// （web-screens.md の「決めたことと理由」）。始めるはつながってから押す操作で、確定すると R5 へ移る。
// 始めるのはやめたので（#632 の段 2）、API は sprints_retired で断る。画面は、新しいセッションへの案内を上に出す

type Candidate = ListRow<"issue_candidates.list">;
type UsageOp = Extract<(typeof OPERATIONS)[number], { name: "usage.get" }>;
type Usage = Extract<ResultOf<UsageOp>, { ok: true }>["item"];
type Machine = ListRow<"machines.list">;

const START = "sprints.create";
const FILTER = "issue_candidates.list";

// 使える量の判定の理由。利用量と上限の項目へのリンクを添える（web-screens.md の「決めたことと理由」の上限）
const CAP_REASONS: ReadonlySet<string> = new Set(["monthly_cap_reached", "place_not_allowed", "inference_not_allowed", "currency_mismatch"]);

// 始められない理由のうち、ほかの画面へ移って直すもの（sprints.md の「始める流れ」）
const NEXT_OF: Readonly<Record<string, { to: "R14" | "R3"; key: MessageKey }>> = {
  not_machine_owner: { to: "R14", key: "screens.sprintStart.actions.openMachines" },
  team_not_enabled: { to: "R14", key: "screens.sprintStart.actions.openMachines" },
  repo_not_allowed: { to: "R14", key: "screens.sprintStart.actions.openMachines" },
  ndf_unusable: { to: "R14", key: "screens.sprintStart.actions.openMachines" },
  issue_in_progress: { to: "R3", key: "screens.sprintStart.actions.openSprints" },
};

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

type Filters = { query: string; repository: string; milestone: string };

const matches = (row: Candidate, { query, repository, milestone }: Filters) => {
  if ((repository !== "" && row.repository !== repository) || (milestone !== "" && row.milestone !== milestone)) return false;
  const q = query.trim().toLowerCase();
  return q === "" || row.title.toLowerCase().includes(q) || row.issue.toLowerCase().includes(q) || `#${row.number}`.includes(q);
};

type Note = { key: MessageKey; alert: boolean };

type StartValues = { machine_id?: string; title?: string; issues: string[]; lanes?: { repository: string; after: string[] }[] };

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

function UsageSection({ usage, unread }: { usage: Usage | null; unread: boolean }) {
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
          // 流せるのは手元のマシンだけ。サービスの実行環境は #372 が足す
          { name: t("screens.sprintDetail.items.place"), value: t(PLACE_KEYS.machine) },
          { name: t("screens.sprintStart.items.usage"), value: usageValue },
        ]}
      />
    </section>
  );
}

// 使える量の判定の理由と、設定の「チーム」（R9）の利用量と上限へのリンク。チームが分からなければリンクを出さない
function CapReason({ reason, teamId }: { reason: string; teamId: string | null }) {
  const { t } = useI18n();
  return (
    <div data-cap="">
      <p className="nd-error" role="alert">
        {t(reasonKey(reason))}
      </p>
      {teamId === null ? null : (
        <p>
          <Link className="nd-link-block" to={`${generatePath(routePath("R9"), { teamId })}?item=usage`}>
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
  filters,
}: {
  candidates: readonly Candidate[];
  selected: readonly string[];
  onToggle: (issue: string, on: boolean) => void;
  filters: Filters;
}) {
  const { t } = useI18n();
  const groups = groupCandidates(candidates.filter((c) => matches(c, filters)));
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
                {c.milestone === null && c.author === null ? null : <span className="nd-note"> {[c.milestone, c.author].filter((v) => v !== null).join(" / ")}</span>}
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

// チームの使える量の読み出しの値。読めた値が無ければ null
type TeamView = { usage: Usage | null; usageUnread: boolean };
const TEAM_LOADING: TeamView = { usage: null, usageUnread: false };
const TEAM_UNREAD: TeamView = { usage: null, usageUnread: true };

// チームの ID で指す読み出し（usage.get）。認可はチームの席で判定する（docs/nd-factory/detail/api.md の「認可」）。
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
  const usageRead = useScreenRead(usageSpec, client, io);
  const usage = usageRead.kind === "rows" ? usageRead.value : null;
  const usageUnread = usageRead.kind === "error" || usageRead.kind === "notFound";
  useEffect(() => onChange({ usage, usageUnread }, teamId), [usage, usageUnread, onChange, teamId]);
  return null;
}

// プロジェクトのチームを、そのマシンで使用しているか。まだ選んでいないマシンと、チームを読めないときは、使用しているとみなす（断るのは API）
const usesTeam = (machine: Machine, teamId: string | null): boolean => teamId === null || (machine.enabled_team_ids?.includes(teamId) ?? true);

// レーンを流す自分のマシン。登録待ちと止めたマシンでは始められないので出さない。使用するチームをオフにしたマシンは、理由を添えて選べなくする
function MachineSection({ machines, teamId, value, onChange, errorKey }: { machines: readonly Machine[] | null; teamId: string | null; value: string; onChange: (id: string) => void; errorKey: MessageKey | undefined }) {
  const { t } = useI18n();
  return (
    <section aria-label={t("fields.sprints_create.machine_id.label")} data-section="machine">
      {machines === null ? (
        <p className="nd-note">{t("screens.sprintStart.items.machinesUnread")}</p>
      ) : machines.length === 0 ? (
        <>
          <p>{t("screens.sprintStart.empty.machines")}</p>
          <p>
            <Link className="nd-link-block" to={routePath("R14")}>
              {t("screens.sprintStart.actions.openMachines")}
            </Link>
          </p>
        </>
      ) : (
        <SelectField
          label={t("fields.sprints_create.machine_id.label")}
          value={value}
          options={[
            ...(value === "" ? [{ value: "", label: t("screens.sprintStart.items.chooseMachine") }] : []),
            ...machines.map((m) => {
              const off = !usesTeam(m, teamId);
              return { value: m.machine_id, disabled: off, label: off ? t("screens.sprintStart.items.machineTeamOff", { name: m.name }) : m.state === "offline" ? t("screens.sprintStart.items.machineOffline", { name: m.name }) : m.name };
            }),
          ]}
          onChange={onChange}
        />
      )}
      {errorKey === undefined ? null : (
        <p className="nd-error" role="alert" data-field-error="machine_id">
          {t(errorKey)}
        </p>
      )}
    </section>
  );
}

// 課題を「<リポジトリ>#<番号>」で指して足す。API が開いている課題かを確かめ、足せない理由をコードで分けて出す（#255）
function AddIssue({ client, io, projectId, returnTo, onAdd }: { client: RouteClient<"R4">; io: ScreenIo; projectId: string; returnTo: string; onAdd: (row: Candidate) => void }) {
  const { t } = useI18n();
  const [issue, setIssue] = useState("");
  const [error, setError] = useState<MessageKey | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    const value = issue.trim();
    const invalid = fieldErrorsOf(checkFields(FILTER, { issue: value }))?.["issue"];
    setError(invalid);
    if (invalid !== undefined) return;
    setBusy(true);
    try {
      const send = () => client.call(FILTER, [{ project_id: projectId, issue: value } as never]);
      let reply = await send();
      if ((await handleAuthReply(reply, io.auth, returnTo)) === "retry") reply = await send();
      const result = reply.kind !== "response" || !reply.result.ok ? null : reply.result.results[0];
      const row = result?.ok === true ? result.items.find((r) => r.issue.toLowerCase() === value.toLowerCase()) : undefined;
      if (row !== undefined) {
        onAdd(row);
        setIssue("");
        return;
      }
      setError(reasonKey(result === null || result === undefined ? "unavailable" : result.ok ? "issue_not_open" : result.reason));
    } catch {
      setError(reasonKey("unavailable"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-add-issue="">
      <TextField label={t("fields.issue_candidates_list.issue.label")} value={issue} onChange={setIssue} errorKey={error} />
      <p>
        <Button needsConnection={!io.online()} disabled={busy} onClick={() => void add()}>
          {t("screens.sprintStart.actions.addIssue")}
        </Button>
      </p>
    </div>
  );
}

const NO_FILTERS: Filters = { query: "", repository: "", milestone: "" };

export function SprintStartScreen({ client, io, frame, params }: RouteScreenProps<"R4">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const projectId = params["projectId"] ?? "";
  const online = io.online();

  // 課題の候補・自分のマシン・使える量は、どれもその場で読む（オフラインでは読めない）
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
  const machinesSpec = useMemo(
    (): ReadSpec<"R4", Machine[]> => ({
      reads: [{ op: "machines.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<Machine>(parts["machines.list"]).filter((m) => m.state === "online" || m.state === "offline"),
    }),
    [returnTo],
  );
  const machinesRead = useScreenRead(machinesSpec, client, io);
  const machines = machinesRead.kind === "rows" || machinesRead.kind === "empty" ? machinesRead.value : null;
  // 使える量は、枠の projects.list の行から決めたこのプロジェクトの今の割り当て先のチームで読む
  const teamOfProject = frame.projectTeams === null ? null : (frame.projectTeams.get(projectId) ?? null);
  // 読めた値は読んだチームと組で持ち、チームが替わった直後に前のチームの値を出さない
  const [team, setTeam] = useState<{ teamId: string; view: TeamView } | null>(null);
  const onTeam = useCallback((view: TeamView, teamId: string) => setTeam({ teamId, view }), []);
  const start = useStart(client, io, projectId, returnTo);

  const [selected, setSelected] = useState<string[]>([]);
  const [after, setAfter] = useState<Record<string, string>>({});
  const [machine, setMachine] = useState("");
  const [title, setTitle] = useState("");
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  // 番号で足した課題のうち、候補の一覧に無いもの
  const [added, setAdded] = useState<Candidate[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [anewOpen, setAnewOpen] = useState(false);

  // 枠の一覧を読めていて、このプロジェクトが載っていなければ、使える量を読めないと出す
  const shown =
    teamOfProject === null ? (frame.projectTeams === null ? TEAM_LOADING : TEAM_UNREAD) : team?.teamId === teamOfProject ? team.view : TEAM_LOADING;
  const { usage } = shown;
  const lanes = lanesOf(selected);
  const blockedBy = usage?.start_blocked ?? null;
  const capReason = blockedBy ?? (start.rejected !== null && CAP_REASONS.has(start.rejected) ? start.rejected : null);

  // つながっているマシンか、登録したマシンが 1 台だけなら、それを選んでおく
  const usable = (machines ?? []).filter((m) => usesTeam(m, teamOfProject));
  const connected = usable.filter((m) => m.state === "online");
  const only = connected.length === 1 ? connected[0] : usable.length === 1 ? usable[0] : undefined;
  const machineId = usable.some((m) => m.machine_id === machine) ? machine : (only?.machine_id ?? "");

  const toggle = (issue: string, on: boolean) => {
    setSelected((list) => (on ? [...list.filter((i) => i !== issue), issue] : list.filter((i) => i !== issue)));
    setErrors({});
  };
  const changeQuery = (value: string) => {
    setFilters((prev) => ({ ...prev, query: value }));
    const message = value === "" ? undefined : fieldErrorsOf(checkFields(FILTER, { query: value }))?.["query"];
    setErrors((prev) => {
      const { query: _q, ...rest } = prev;
      return message !== undefined ? { ...rest, query: message } : rest;
    });
  };
  const changeAfter = (lane: string, before: string) => setAfter((prev) => ({ ...prev, [lane]: before }));

  const choices = (values: readonly string[]) => [{ value: "", label: t("screens.sprintStart.items.all") }, ...[...new Set(values)].sort().map((v) => ({ value: v, label: v }))];

  const submit = () => {
    // 選び直して消えたレーンの順は送らない。順を付けたレーンだけを送り、無ければ並列にする
    const ordered = lanes.filter((lane) => (after[lane] ?? "") !== "" && lanes.includes(after[lane]!));
    const values: StartValues = {
      ...(machineId === "" ? {} : { machine_id: machineId }),
      ...(title.trim() === "" ? {} : { title: title.trim() }),
      issues: selected,
      ...(ordered.length === 0 ? {} : { lanes: ordered.map((lane) => ({ repository: lane, after: [after[lane]!] })) }),
    };
    const invalid = fieldErrorsOf(checkFields(START, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    start.submit(values);
  };

  const found = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const candidates = found === null ? null : [...found, ...added.filter((a) => !found.some((c) => c.issue === a.issue))];
  const add = (row: Candidate) => {
    setAdded((prev) => [...prev.filter((a) => a.issue !== row.issue), row]);
    // 絞り込みに隠れると足せたかが分からないので、外して見せる
    setFilters(NO_FILTERS);
    toggle(row.issue, true);
  };
  const next = start.rejected === null ? undefined : NEXT_OF[start.rejected];
  const teamId = usage?.team_id ?? teamOfProject;

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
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
        {machinesRead.kind === "loading" ? null : (
          <MachineSection
            machines={machines}
            teamId={teamOfProject}
            value={machineId}
            onChange={(id) => {
              setMachine(id);
              setErrors({});
            }}
            errorKey={errors["machine_id"]}
          />
        )}
        <TextField label={t("fields.sprints_create.title.label")} value={title} onChange={setTitle} errorKey={errors["title"]} />
        <TextField label={t("fields.issue_candidates_list.query.label")} value={filters.query} onChange={changeQuery} errorKey={errors["query"]} />
        <SelectField
          label={t("fields.issue_candidates_list.repository.label")}
          value={filters.repository}
          options={choices(candidates.map((c) => c.repository))}
          onChange={(repository) => setFilters((prev) => ({ ...prev, repository }))}
        />
        <SelectField
          label={t("fields.issue_candidates_list.milestone.label")}
          value={filters.milestone}
          options={choices(candidates.flatMap((c) => c.milestone ?? []))}
          onChange={(milestone) => setFilters((prev) => ({ ...prev, milestone }))}
        />
        <AddIssue client={client} io={io} projectId={projectId} returnTo={returnTo} onAdd={add} />
        <p className="nd-note" data-selected={selected.length}>
          {t("screens.sprintStart.items.selected", { count: selected.length })}
        </p>
        <CandidateList candidates={candidates} selected={selected} onToggle={toggle} filters={errors["query"] === undefined ? filters : { ...filters, query: "" }} />
        <LanePlan lanes={lanes} after={after} onAfter={changeAfter} />
        <UsageSection usage={usage} unread={shown.usageUnread} />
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
          {next === undefined ? null : (
            <p>
              <Link className="nd-link-block" to={next.to === "R3" ? generatePath(routePath("R3"), { projectId }) : routePath("R14")}>
                {t(next.key)}
              </Link>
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
      <SprintsRetired />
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

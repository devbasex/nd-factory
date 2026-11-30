import { useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { FrameState, ListRow, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";

// R13 操作の記録。時刻・主体（人か、だれの委任のどのクライアントか）・入口・操作・対象・結果を新しい順に出し、
// 絞り込み（プロジェクト・主体・入口・期間）と古い分の読み足しを置く（screens.md の「設定の各画面」の R13 の行）。
// 秘密と個人情報の値は記録に無いので、画面も出さない（I9）。行の形が持つ項目だけを描き、ほかの値を読まない。
// メンバーには自分と自分の委任の記録だけが返り（サーバーの認可）、主体の絞り込みを出さない。オフラインでは「読めない」画面

type AuditRecord = ListRow<"audit_records.list">;
type Entry = AuditRecord["entry"];
type Outcome = AuditRecord["result"]["outcome"];

const ENTRIES: readonly Entry[] = ["screen", "api", "mcp", "runner", "machine", "github", "scheduled", "db_setup"];
const ENTRY_KEYS: Record<Entry, MessageKey> = {
  screen: "screens.audit.entries.screen",
  api: "screens.audit.entries.api",
  mcp: "screens.audit.entries.mcp",
  runner: "screens.audit.entries.runner",
  machine: "screens.audit.entries.machine",
  github: "screens.audit.entries.github",
  scheduled: "screens.audit.entries.scheduled",
  db_setup: "screens.audit.entries.db_setup",
};
const OUTCOMES: Record<Outcome, { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  ok: { tone: "done", key: "screens.audit.outcomes.ok" },
  partial: { tone: "waiting", key: "screens.audit.outcomes.partial" },
  rejected: { tone: "failed", key: "screens.audit.outcomes.rejected" },
};

// 期間の絞り込み。終わりは今で、始まりを今から遡って決める
const PERIODS = { all: null, day: 1, week: 7, month: 30 } as const;
type Period = keyof typeof PERIODS;
const PERIOD_KEYS: Record<Period, MessageKey> = {
  all: "screens.audit.periods.all",
  day: "screens.audit.periods.day",
  week: "screens.audit.periods.week",
  month: "screens.audit.periods.month",
};
const DAY_MS = 24 * 60 * 60 * 1000;

type Filters = { project: string; actor: string; entry: string; period: Period };
const NO_FILTERS: Filters = { project: "", actor: "", entry: "", period: "all" };

function ActorText({ actor }: { actor: AuditRecord["actor"] }) {
  const { t } = useI18n();
  if (actor.kind === "system") return <span>{t("screens.audit.items.system")}</span>;
  const name = actor.display_name === "" ? t("screens.audit.items.noName") : actor.display_name;
  if (actor.kind === "human") return <span>{name}</span>;
  return <span>{t("screens.audit.items.delegation", { name, client: actor.client_name })}</span>;
}

function RecordRow({ record }: { record: AuditRecord }) {
  const { t } = useI18n();
  const outcome = OUTCOMES[record.result.outcome];
  return (
    <li className="nd-queue-row" data-record={record.record_id}>
      <TimeText iso={record.occurred_at} mode="absolute" />
      <ActorText actor={record.actor} />
      <span className="nd-note">{t(ENTRY_KEYS[record.entry])}</span>
      <span>{record.operation}</span>
      {record.target === null ? null : <span className="nd-note">{record.target}</span>}
      <StatusBadge tone={outcome.tone} labelKey={outcome.key} />
      {record.result.reasons.length === 0 ? null : (
        <span className="nd-note">
          {record.result.status} {record.result.reasons.map((r) => t(reasonKey(r))).join("・")}
        </span>
      )}
    </li>
  );
}

// 絞り込みのプロジェクト。枠の projects.list の行のうち、このチームに今割り当てたもの。名前は場所の一覧から引く
function projectOptionsOf(frame: FrameState, teamId: string): { value: string; label: string }[] {
  if (frame.projectTeams === null) return [];
  const names = new Map((frame.places ?? []).map((p) => [p.to, p.name]));
  return [...frame.projectTeams].filter(([, team]) => team === teamId).map(([id]) => ({ value: id, label: names.get(`/p/${id}`) ?? id }));
}

// 主体の絞り込み。読めた記録に現れた人（委任の主体を含む）から選ぶ
function actorOptionsOf(records: readonly AuditRecord[]): { value: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const r of records) if (r.actor.kind !== "system" && !seen.has(r.actor.user_id)) seen.set(r.actor.user_id, r.actor.display_name);
  return [...seen].map(([value, label]) => ({ value, label: label === "" ? value : label }));
}

export function AuditScreen({ client, io, frame, params }: RouteScreenProps<"R13">) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  const teamId = params["teamId"] ?? "";
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const owner = frame.role(null) === "owner";
  const clock = io.clock;
  const spec = useMemo((): ReadSpec<"R13", AuditRecord[]> => {
    // 期間は選び直したときの時刻から遡る
    const days = PERIODS[filters.period];
    const from = days === null ? null : new Date(clock.epochMs() - days * DAY_MS).toISOString();
    return {
      reads: [
        {
          op: "audit_records.list",
          item: {
            team_id: teamId,
            limit: 50,
            ...(filters.project === "" ? {} : { project_id: filters.project }),
            ...(filters.actor === "" || !owner ? {} : { actor: filters.actor }),
            ...(filters.entry === "" ? {} : { entry: filters.entry }),
            ...(from === null ? {} : { from }),
          },
          pages: "first",
        },
      ],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["audit_records.list"] ?? []) as AuditRecord[],
    };
  }, [teamId, returnTo, filters, owner, clock]);
  const read = useScreenRead(spec, client, io);
  const records = read.kind === "rows" ? read.value : [];
  // 主体の選択肢は読めた記録から作る。選んだ主体は、絞り込んだ結果に無くても選択肢に残す
  const seen = actorOptionsOf(records);
  const actors = filters.actor === "" || seen.some((a) => a.value === filters.actor) ? seen : [...seen, { value: filters.actor, label: filters.actor }];
  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const all = { value: "", label: t("screens.audit.filters.all") };

  const filtersView = (
    <section aria-label={t("screens.audit.sections.filters")} data-section="filters">
      <SelectField
        label={t("fields.audit_records_list.project_id.label")}
        value={filters.project}
        options={[all, ...projectOptionsOf(frame, teamId)]}
        onChange={(v) => set({ project: v })}
      />
      {owner ? (
        <SelectField label={t("fields.audit_records_list.actor.label")} value={filters.actor} options={[all, ...actors]} onChange={(v) => set({ actor: v })} />
      ) : null}
      <SelectField
        label={t("fields.audit_records_list.entry.label")}
        value={filters.entry}
        options={[all, ...ENTRIES.map((e) => ({ value: e, label: t(ENTRY_KEYS[e]) }))]}
        onChange={(v) => set({ entry: v })}
      />
      <SelectField
        label={t("screens.audit.filters.period")}
        value={filters.period}
        options={(Object.keys(PERIODS) as Period[]).map((p) => ({ value: p, label: t(PERIOD_KEYS[p]) }))}
        onChange={(v) => set({ period: v in PERIODS ? (v as Period) : "all" })}
      />
    </section>
  );

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (read.kind === "empty") body = <EmptyState kind="empty" nextTo="/" />;
  else if (read.kind !== "rows") body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      <div data-state="rows">
        <ul className="nd-queue">
          {records.map((r) => (
            <RecordRow key={r.record_id} record={r} />
          ))}
        </ul>
        {read.loadMore === null ? null : (
          <p>
            <Button onClick={read.loadMore}>{t("screens.audit.actions.older")}</Button>
          </p>
        )}
      </div>
    );
  }

  return (
    <>
      <TopBar title={t("routes.audit.title")} description={frame.teams?.find((x) => x.team_id === teamId)?.name} />
      {read.kind === "rows" || read.kind === "empty" ? filtersView : null}
      {body}
    </>
  );
}

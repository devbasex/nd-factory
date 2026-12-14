import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { FrameState, ListRow, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { planKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { MoneyText } from "../ui/money-text.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { minorDigitsOf } from "./shared/currency.ts";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog, errorsOf, ListState, rowsOf } from "./shared/settings-parts.tsx";

// 設定の「チーム」（R9）の利用量と上限の項目。料金プランの名前・今月の使った額と上限額・使える量（判定が返す理由）・費用の記録（スプリントごと、新しい順）を出し、
// 持ち主には月間上限額を変える操作を出す（users-and-teams.md の「画面の決まり」）。オフラインでは「読めない」画面。
// 上限額を今月の使った額より小さくして保存するときは、確認のダイアログで、この後スプリントを始められなくなることを出す

type Usage = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "usage.get" }>>, { ok: true }>["item"];
type UsageRecord = ListRow<"usage_records.list">;
type Money = Usage["used"];

const CAP = "spend_caps.update";

const major = (m: Money) => m.amount_minor / 10 ** minorDigitsOf(m.currency);
const Amount = ({ money }: { money: Money }) => <MoneyText amount={major(money)} currency={money.currency} />;

// 入れた額（チームの通貨の主の単位）を最小単位の整数へ直す。数でない・桁が通貨の最小単位より細かいときは null
function minorOf(text: string, currency: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const digits = minorDigitsOf(currency);
  const [whole = "0", fraction = ""] = trimmed.split(".");
  if (fraction.length > digits) return null;
  return Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, "0") || "0");
}

// 費用の記録をスプリントごとにまとめる。額は通貨ごとに最小単位で足し、最後の記録が新しいスプリントから並べる
type SprintCost = { sprintId: string; projectId: string; last: string; totals: Money[] };
function costsBySprint(records: readonly UsageRecord[]): SprintCost[] {
  const groups = new Map<string, { projectId: string; last: string; sums: Map<string, number> }>();
  for (const r of records) {
    const g = groups.get(r.sprint_id) ?? { projectId: r.project_id, last: r.occurred_at, sums: new Map<string, number>() };
    if (r.occurred_at > g.last) g.last = r.occurred_at;
    g.sums.set(r.amount.currency, (g.sums.get(r.amount.currency) ?? 0) + r.amount.amount_minor);
    groups.set(r.sprint_id, g);
  }
  return [...groups]
    .map(([sprintId, g]) => ({
      sprintId,
      projectId: g.projectId,
      last: g.last,
      totals: [...g.sums].map(([currency, amount_minor]) => ({ amount_minor, currency })),
    }))
    .sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
}

// 表示の名前を持たないプランは、設定の表の名前のまま出す
function PlanName({ plan }: { plan: string }) {
  const { t } = useI18n();
  const key = planKey(plan);
  return <span data-part="plan">{key === null ? plan : t(key)}</span>;
}

function UsageSection({ usage }: { usage: Usage }) {
  const { t } = useI18n();
  return (
    <section aria-label={t("screens.usage.sections.usage")} data-section="usage">
      <h2>{t("screens.usage.sections.usage")}</h2>
      <DetailList
        items={[
          { name: t("screens.usage.items.plan"), value: <PlanName plan={usage.plan} /> },
          { name: t("screens.usage.items.month"), value: usage.month },
          { name: t("screens.usage.items.used"), value: <Amount money={usage.used} /> },
          {
            name: t("screens.usage.items.cap"),
            value: <span data-part="cap">{usage.cap === null ? t("screens.usage.items.noCap") : <Amount money={usage.cap} />}</span>,
          },
          {
            name: t("screens.usage.items.start"),
            value: usage.start_blocked === null ? t("screens.usage.items.startable") : t(reasonKey(usage.start_blocked)),
          },
        ]}
      />
    </section>
  );
}

// 月間上限額を変える（持ち主だけ）。通貨はチームの通貨で固定し、今の上限額か使った額の通貨を使う
function CapForm({ usage, action, online }: { usage: Usage; action: SettingsAction; online: boolean }) {
  const { t } = useI18n();
  const currency = (usage.cap ?? usage.used).currency;
  const [text, setText] = useState(usage.cap === null ? "" : String(major(usage.cap)));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [below, setBelow] = useState<number | null>(null);

  const save = (amount: number) => {
    setBelow(null);
    action.run(CAP, { amount }, { ids: { team_id: usage.team_id }, check: { version: usage.version } }, "screens.usage.states.saved");
  };
  const submit = () => {
    const amount = text.trim() === "" ? undefined : (minorOf(text, currency) ?? Number.NaN);
    const checked = errorsOf(CAP, { amount });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null || amount === undefined) return;
    // 使った額より小さい上限額は、この後スプリントを始められなくなるので、確認してから保存する
    if (amount < usage.used.amount_minor) setBelow(amount);
    else save(amount);
  };
  return (
    <section aria-label={t("screens.usage.sections.cap")} data-section="cap">
      <h2>{t("screens.usage.sections.cap")}</h2>
      <TextField label={t("fields.spend_caps_update.amount.label")} value={text} onChange={setText} errorKey={errors["amount"]} />
      <p className="nd-note">{t("screens.usage.items.currency", { currency })}</p>
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={submit}>
          {t("screens.usage.actions.save")}
        </Button>
      </p>
      <ConfirmDialog
        open={below !== null}
        title={t("screens.usage.below.title")}
        body={t("screens.usage.below.body")}
        confirmLabel={t("screens.usage.actions.confirm")}
        onConfirm={() => (below === null ? undefined : save(below))}
        onClose={() => setBelow(null)}
      />
    </section>
  );
}

type RecordsProps = { client: RouteScreenProps<"R9">["client"]; io: RouteScreenProps<"R9">["io"]; projects: readonly string[]; returnTo: string };

// 費用の記録。チームに今割り当てたプロジェクトを指して新しい順に読み、下で古い分を読み足す。読み足した分もスプリントごとにまとめ直す
function RecordsList({ client, io, projects, returnTo }: RecordsProps) {
  const key = projects.join(",");
  const spec = useMemo(
    (): ReadSpec<"R9", UsageRecord[]> => ({
      reads: [{ op: "usage_records.list", item: { project_ids: key.split(","), limit: 100 }, pages: "first" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["usage_records.list"] ?? []) as UsageRecord[],
    }),
    [key, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const rows = rowsOf(read);
  return <RecordsSection records={Array.isArray(rows) ? costsBySprint(rows) : rows} loadMore={read.loadMore} />;
}

function RecordsSection({ records, loadMore }: { records: SprintCost[] | "loading" | "unread"; loadMore: (() => void) | null }) {
  const { t } = useI18n();
  return (
    <section aria-label={t("screens.usage.sections.records")} data-section="records">
      <h2>{t("screens.usage.sections.records")}</h2>
      <ListState rows={records} emptyKey="screens.usage.empty.records" unreadKey="screens.usage.items.unread">
        {Array.isArray(records) &&
          records.map((c) => (
            <li key={c.sprintId} data-sprint={c.sprintId}>
              <Link className="nd-queue-row" to={generatePath(routePath("R5"), { projectId: c.projectId, sprintId: c.sprintId })}>
                <span>
                  {c.totals.map((m) => (
                    <Amount key={m.currency} money={m} />
                  ))}
                </span>
                <TimeText iso={c.last} mode="absolute" />
              </Link>
            </li>
          ))}
      </ListState>
      {loadMore === null ? null : (
        <p>
          <Button onClick={loadMore}>{t("screens.usage.actions.older")}</Button>
        </p>
      )}
    </section>
  );
}

// チームに今割り当てたプロジェクト。枠の projects.list の行から取り、読めていなければ null
const teamProjectsOf = (frame: FrameState, teamId: string): string[] | null =>
  frame.projectTeams === null ? null : [...frame.projectTeams].filter(([, team]) => team === teamId).map(([project]) => project);

// 設定の項目の行に出す状態と今の値。上限額を決めていなければ未設定（無くても動くので要対応にしない）
export type UsageSummary = { state: "done" | "unset"; value: ReactNode };

export function UsageScreen({ client, io, frame, params, onSummary }: RouteScreenProps<"R9"> & { onSummary?: (summary: UsageSummary | null) => void }) {
  const { t } = useI18n();
  const location = useLocation();
  const returnTo = `${location.pathname}?item=usage`;
  const teamId = params["teamId"] ?? "";
  const projects = teamProjectsOf(frame, teamId);
  const spec = useMemo(
    (): ReadSpec<"R9", Usage | null> => ({
      reads: [{ op: "usage.get", item: { team_id: teamId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["usage.get"] ?? null) as Usage | null,
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  // 上限額を変えても費用の記録は変わらないので、確定の後は使える量だけを読み直す
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.usage.states.failed", reload: read.reload });
  const owner = frame.role(null) === "owner";
  const online = io.online();
  const usage = read.kind === "rows" ? read.value : null;
  useEffect(() => {
    if (onSummary === undefined) return;
    if (usage === null) return onSummary(null);
    onSummary({
      state: usage.cap === null ? "unset" : "done",
      value: (
        <>
          {t("screens.usage.items.used")} <Amount money={usage.used} /> ・ {t("screens.usage.items.cap")} {usage.cap === null ? t("screens.usage.items.noCap") : <Amount money={usage.cap} />}
        </>
      ),
    });
  }, [usage, onSummary, t]);

  let body;
  if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (usage === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else {
    body = (
      // 上限額を決めていなければ未設定の状態（#28 の設計の「いつもある設定を読む」）
      <div data-state={usage.cap === null ? "unset" : "rows"}>
        <ActionNotes action={action} online={online} />
        <UsageSection usage={usage} />
        {usage.cap === null ? <p className="nd-note">{t("screens.usage.empty.cap")}</p> : null}
        {owner ? <CapForm key={`${usage.team_id}:${usage.version}`} usage={usage} action={action} online={online} /> : null}
        {projects === null ? (
          <RecordsSection records="loading" loadMore={null} />
        ) : projects.length === 0 ? (
          <RecordsSection records={[]} loadMore={null} />
        ) : (
          <RecordsList client={client} io={io} projects={projects} returnTo={returnTo} />
        )}
      </div>
    );
  }

  return (
    <>
      {body}
      <BlindDialog action={action} />
    </>
  );
}

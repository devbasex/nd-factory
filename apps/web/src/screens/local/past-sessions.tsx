import { useContext, useId, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { includesWords } from "../frame/search-candidates.ts";
import { useWriter } from "../shared/use-writer.ts";
import { controlBlock, UnsavedCounts } from "./session-control.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { containerKey, inTeam, type ListedSession, sortSessions } from "./session-list.ts";
import { unsavedOf } from "./session-marks.ts";
import { nameOf, SessionRow } from "./session-nav.tsx";

// R25 過去のセッション（docs/nd-factory/detail/local-conversation.md の「過去のセッション」）。
// 停止中のものをすべて並べ、探す・左ペインに固定する・まとめて削除する。値は枠の一覧と同じものを使う

type ContainerRow = ListRow<"session_containers.list">;

// 内訳の分け方。どれか 1 つに当たる
const KINDS = {
  resumable: (session: ListedSession) => session.isCurrent,
  // 削除したセッションの会話と、同じコンテナの前の会話・`ndf run` の会話
  record: (session: ListedSession) => !session.isCurrent && session.row.container_id.startsWith("ses_"),
  outside: (session: ListedSession) => !session.isCurrent && !session.row.container_id.startsWith("ses_"),
};
const FILTERS = {
  all: () => true,
  ...KINDS,
  unsaved: (session: ListedSession) => unsavedOf(session) !== null,
};
type Filter = keyof typeof FILTERS;
const FILTER_ORDER: readonly Filter[] = ["all", "resumable", "unsaved", "record", "outside"];

// 削除を確かめる 1 件。未保存の変更は、開いたときに見せた数を送る
type Target = { key: string; name: string; container: ContainerRow };

// teamId はヘッダーで選んでいるチーム。null は「すべてのチーム」
export type PastSessionsProps = { client: RouteClient<"R25">; io: ScreenIo; teamId: string | null };

export function PastSessionsScreen(props: PastSessionsProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const sessions = inTeam(sortSessions([...feed.rows, ...feed.withoutSession]), props.teamId).filter((session) => session.state === "stopped");
  let body;
  if (feed.kind === "error") body = <ErrorNotice code="unavailable" onRetry={feed.reload} />;
  else if (feed.kind === "uncached") body = <EmptyState kind="offlineNotCached" nextTo={routePath("R14")} />;
  else if (feed.kind === "loading") body = <Loading />;
  else if (sessions.length === 0) body = <EmptyState kind="empty" nextTo={routePath("R2")} />;
  else body = <PastList {...props} sessions={sessions} />;
  return (
    <>
      <TopBar title={t("routes.pastSessions.title")} />
      {body}
    </>
  );
}

function PastList({ client, io, sessions }: PastSessionsProps & { sessions: readonly ListedSession[] }) {
  const i18n = useI18n();
  const { t } = i18n;
  const feed = useContext(SessionFeedContext);
  const search = useId();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [targets, setTargets] = useState<readonly Target[] | null>(null);
  const removal = useBulkDelete(client, io, feed.reload);
  const teamName = (session: ListedSession) => feed.teams?.find((team) => team.team_id === session.teamId)?.name ?? null;

  const shown = sessions.filter(FILTERS[filter]).filter((session) => {
    const { machine, row, folder, branch, lastHuman } = session;
    return includesWords([nameOf(session, i18n), machine.name, row.place?.name, folder, branch, lastHuman, teamName(session)].join("\n"), query);
  });
  const deletable = shown.flatMap((session): Target[] => {
    const { container, machine, isCurrent } = session;
    if (!isCurrent || container === null || container.state === "deleting" || controlBlock("delete", { online: io.online(), machine, teamId: null }) !== null) return [];
    return [{ key: containerKey(container), name: nameOf(session, i18n), container }];
  });
  // 絞り込みで隠れたものは、選んであっても削除しない
  const chosen = deletable.filter(({ key }) => checked.has(key));
  const check = (keys: readonly string[], on: boolean) => setChecked((before) => new Set(on ? [...before, ...keys] : [...before].filter((key) => !keys.includes(key))));

  const confirm = async (sending: readonly Target[]) => {
    setTargets(null);
    const sent = await removal.run(sending);
    check(sent, false);
  };

  return (
    <section className="nd-past" data-state="rows">
      <p className="nd-note">{t("local.past.note")}</p>
      <div className="nd-past-filters">
        <div className="nd-field">
          <label htmlFor={search}>{t("local.past.search")}</label>
          <input id={search} type="search" autoComplete="off" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <SelectField
          label={t("local.past.filter.label")}
          value={filter}
          options={FILTER_ORDER.map((value) => ({ value, label: t(`local.past.filter.${value}`, { count: sessions.filter(FILTERS[value]).length }) }))}
          onChange={(value) => setFilter(value as Filter)}
        />
      </div>
      <div className="nd-past-actions">
        <label className="nd-past-all">
          <input type="checkbox" disabled={deletable.length === 0 || removal.busy} checked={deletable.length > 0 && chosen.length === deletable.length} onChange={(event) => check(deletable.map(({ key }) => key), event.target.checked)} />
          {t("local.past.selectAll", { count: deletable.length })}
        </label>
        <Button variant="danger" needsConnection={!io.online()} disabled={chosen.length === 0 || removal.busy} onClick={() => setTargets(chosen)}>
          {t("local.past.delete", { count: chosen.length })}
        </Button>
      </div>
      {removal.busy ? <WorkingNote label={t("local.past.sending")} /> : null}
      {removal.result === null ? null : (
        <p className="nd-note" role={removal.result.failed === 0 ? "status" : "alert"} data-part="past-result">
          {removal.result.sent === 0 ? null : t("local.past.sent", { count: removal.result.sent })} {removal.result.failed === 0 ? null : t("local.past.notSent", { count: removal.result.failed })}
        </p>
      )}
      {shown.length === 0 ? <p role="status">{t("local.past.noMatch")}</p> : null}
      <div className="nd-sessions">
        <ul>
          {shown.map((session) => {
            const target = deletable.find(({ container }) => container === session.container && session.isCurrent);
            return (
              <SessionRow
                key={session.key}
                session={session}
                feed={feed}
                team={teamName(session)}
                badge={false}
                lead={
                  <label className="nd-past-check">
                    <input type="checkbox" aria-label={t("local.past.select", { name: nameOf(session, i18n) })} disabled={target === undefined || removal.busy} checked={target !== undefined && checked.has(target.key)} onChange={(event) => check(target === undefined ? [] : [target.key], event.target.checked)} />
                  </label>
                }
              />
            );
          })}
        </ul>
      </div>
      {targets === null ? null : <DeleteDialog targets={targets} onConfirm={() => void confirm(targets)} onClose={() => setTargets(null)} />}
    </section>
  );
}

function DeleteDialog({ targets, onConfirm, onClose }: { targets: readonly Target[]; onConfirm: () => void; onClose: () => void }) {
  const { t } = useI18n();
  const unsaved = targets.flatMap(({ key, name, container }) => (container.unsaved === null ? [] : [{ key, name, unsaved: container.unsaved }]));
  return (
    <ConfirmDialog
      open
      danger
      title={t("local.past.confirm.title", { count: targets.length })}
      body={t("local.past.confirm.body")}
      confirmLabel={t(unsaved.length === 0 ? "local.control.confirm.delete.action" : "local.control.confirm.deleteUnsaved.action")}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      {unsaved.length === 0 ? null : (
        <div data-part="confirm-unsaved">
          <strong>{t("local.past.confirm.unsaved", { count: unsaved.length })}</strong>
          <ul>
            {unsaved.map((one) => (
              <li key={one.key}>
                {one.name}: <UnsavedCounts unsaved={one.unsaved} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </ConfirmDialog>
  );
}

// 1 件ずつ順に指示を送る。1 件の失敗でほかを止めない。画面を離れたら、残りは送らない
function useBulkDelete(client: RouteClient<"R25">, io: ScreenIo, reload: () => void) {
  const writer = useWriter(client, io, { returnTo: routePath("R25") });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ sent: number; failed: number } | null>(null);
  const run = async (targets: readonly Target[]): Promise<readonly string[]> => {
    setBusy(true);
    setResult(null);
    const sent: string[] = [];
    for (const { key, container } of targets) {
      const { machine_id, session_id, unsaved } = container;
      const outcome = await writer.submit("session_containers.delete", unsaved === null ? {} : { confirmed: unsaved }, { ids: { machine_id, session_id } }).catch(() => null);
      if (outcome?.kind === "aborted") break;
      if (outcome?.kind === "confirmed") sent.push(key);
    }
    setBusy(false);
    setResult({ sent: sent.length, failed: targets.length - sent.length });
    reload();
    return sent;
  };
  return { busy, result, run };
}

import { NDF_PC_PLACE } from "@nd-factory/contracts/rows/local";
import { useCallback, useContext, useEffect, useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { scopeName } from "./ndf-settings-scope.ts";
import { BLOCKED_KEYS, ChangeBadge, DraftBar, type Editing, RecentChanges, RepositoryBadge, ScopeEditor, useChanges } from "./ndf-settings-edit.tsx";
import { defaultPlace, type Drafts, groupsOf, latestChange, matchesQuery, type NdfPick, type NdfPlace, newestReading, placeOfScope, placesOf, readersOf, repositoryNamesOf, rowsOfReading, SCOPES, type Scope, settableRows, type SettingRow, statusOf, unusedKeysOf, userValueOf, valueOfScope, valueText } from "./ndf-settings-view.ts";
import { useLastOpened } from "./shared/last-opened.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { usePollWhile } from "./shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { useVisibleReload } from "./shared/visible-reload.ts";
import { SettingsFrame } from "./settings/settings-frame.tsx";

// R23 ndf設定（#752。detail/ndf-settings.md）。スコープを先に選び、そのスコープに要る場所（所有PC・リポジトリ）だけを下で選ぶ（#1571）。
// 所有PC とリポジトリでは、選んだ場所で NDF の今効いている値と決めたスコープを読み、ユーザーではユーザーの値を読む。
// 値は、行を開いて変える（ndf-settings-edit.tsx）。検索で 1 件に絞れたら、その行を開く。
// 値・スコープ・使わなかった理由は NDF の答えのままで、優先順位と重ね方をここに書かない。キーの名前も画面のコードに書かない

type Reading = ListRow<"ndf_settings.list">;

// 開いた場所を PC が読み直すのを待つ間の、読み直しの間隔と長さ
const WAIT_RELOAD_MS = 3_000;
const WAIT_MAX_MS = 45_000;
// PC は、見ている場所を 1 分ごとに読む。これより新しい値なら、開いた直後に待たない
const FRESH_MS = 60_000;

const REASON_KEYS: Readonly<Record<string, MessageKey>> = {
  overridden: "settings.ndf.reasons.overridden",
  larger: "settings.ndf.reasons.larger",
  smaller: "settings.ndf.reasons.smaller",
  scope_not_allowed: "settings.ndf.reasons.scope_not_allowed",
  invalid: "settings.ndf.reasons.invalid",
  removed: "settings.ndf.reasons.removed",
};
const PROBLEM_KEYS: Readonly<Record<NonNullable<Reading["problem"]>["code"], MessageKey>> = {
  unsupported: "settings.ndf.problems.unsupported",
  format_unknown: "settings.ndf.problems.format_unknown",
  ndf_missing: "settings.ndf.problems.ndf_missing",
  unreadable: "settings.ndf.problems.unreadable",
};

export function NdfSettingsScreen({ client, io, frame }: RouteScreenProps<"R23">) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const last = useLastOpened(io.device, frame.deviceOpening === true);
  const [search, setSearch] = useSearchParams();
  // 設定可能な項目だけに絞るか。場所を切り替えると下の部品は作り直すので、ここで持つ
  const [only, setOnly] = useState(true);
  // 選んだ所有PC とリポジトリ。スコープを行き来しても保つ（#1571）
  const [picked, setPicked] = useState<NdfPick | null>(null);
  // まだ Pull Request にしていないリポジトリの変更。スコープを行き来しても保ち、ほかの場所を選ぶと捨てる
  const [held, setHeld] = useState<{ readonly placeId: string; readonly drafts: Drafts } | null>(null);
  const places = useMemo(() => placesOf(feed), [feed]);
  const chosen = search.get("scope");
  const scope: Scope = SCOPES.find((s) => s === chosen) ?? "user";
  const setParam = (name: string, value: string) =>
    setSearch(
      (before) => {
        const next = new URLSearchParams(before);
        next.set(name, value);
        return next;
      },
      { replace: true },
    );
  // 選ぶ前は、URL の ?place=、無ければ最後に開いたセッションの場所から始める。スコープに要らない部分は使わない
  const initial = places.find((p) => p.id === search.get("place")) ?? (last === undefined ? undefined : defaultPlace(places, last === null ? null : { machineId: last.machine_id, sessionId: last.container_id }));
  const pick: NdfPick | undefined = picked ?? (initial === undefined ? undefined : { machineId: initial?.machineId ?? null, repository: initial?.kind === "repository" ? initial.name : null });
  const place = scope === "user" || pick === undefined ? null : placeOfScope(places, scope, pick);
  const choose = (next: NdfPick) => {
    setPicked(next);
    const at = scope === "user" ? null : placeOfScope(places, scope, next);
    if (at !== null) setParam("place", at.id);
  };

  let body;
  if (feed.kind === "uncached") body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (feed.kind === "error") body = <ErrorNotice code="unavailable" onRetry={feed.reload} />;
  else if (feed.kind === "ready" && places.length === 0) {
    body = (
      <div data-part="ndf-no-machine" data-state="empty">
        <p>
          <strong>{t("settings.ndf.noMachine.title")}</strong>
        </p>
        <p>{t("settings.ndf.noMachine.body")}</p>
        <Link className="nd-button" data-variant="primary" to={routePath("R20")}>
          {t("settings.ndf.noMachine.act")}
        </Link>
      </div>
    );
  } else if (feed.kind !== "ready") body = <Loading />;
  else {
    const filter = { only, setOnly };
    const draftsOf = (at: NdfPlace) => ({ drafts: held?.placeId === at.id ? held.drafts : {}, setDrafts: (drafts: Drafts) => setHeld({ placeId: at.id, drafts }) });
    let settings;
    if (scope === "user") settings = <UserSettings places={places.filter((p) => p.kind === "pc")} client={client} io={io} filter={filter} />;
    else if (pick === undefined) settings = <Loading />;
    else if (place === null) settings = <p data-part="ndf-no-repository">{t("settings.ndf.noRepository")}</p>;
    else {
      settings = (
        <>
          {/* 選ぶのはスコープに要るものだけで、コンテナは出さない。repo の値はリポジトリのセッションから裏で読む（#1374・#1571） */}
          <fieldset className="nd-field" data-part="ndf-place">
            <legend>{t("settings.ndf.place")}</legend>
            {scope === "repo" ? <Choice label={t("settings.ndf.repository")} value={place.name} options={repositoryNamesOf(places).map((name) => ({ value: name, label: name }))} onChange={(repository) => choose({ machineId: pick.machineId, repository })} /> : null}
            <Choice label={t("settings.ndf.machine")} value={place.machineId} options={(scope === "repo" ? readersOf(places, place.name) : places.filter((p) => p.kind === "pc")).map((p) => ({ value: p.machineId, label: p.machineName }))} onChange={(machineId) => choose({ machineId, repository: place.kind === "repository" ? place.name : pick.repository })} />
          </fieldset>
          {place.kind === "repository" && place.session !== "running" ? (
            <p role="status" data-part="ndf-no-session" data-session={place.session}>
              {t(place.session === "none" ? "settings.ndf.noSession.none" : "settings.ndf.noSession.stopped", { repository: place.name })}
            </p>
          ) : null}
          <PlaceSettings key={place.id} place={place} scope={scope} client={client} io={io} filter={filter} {...draftsOf(place)} />
        </>
      );
    }
    body = (
      <>
        <p className="nd-note">{t("settings.ndf.lead")}</p>
        <p id="ndf-scope-label">{t("settings.ndf.scope")}</p>
        <div className="nd-ndf-scopes" role="group" aria-labelledby="ndf-scope-label">
          {SCOPES.map((s) => (
            <button key={s} type="button" aria-pressed={s === scope} onClick={() => setParam("scope", s)}>
              {scopeName(t, s)}
            </button>
          ))}
        </div>
        {settings}
      </>
    );
  }
  return (
    <SettingsFrame tab="ndf" items={[]}>
      {body}
    </SettingsFrame>
  );
}

/** 選択の欄。選べるものが 1 つだけなら、欄にせず名前だけを書く */
function Choice({ label, value, options, onChange }: { label: string; value: string; options: readonly { value: string; label: string }[]; onChange: (value: string) => void }) {
  if (options.length > 1) return <SelectField label={label} value={value} options={options} onChange={onChange} />;
  return (
    <p data-part="ndf-only-choice">
      {label}: <strong>{options[0]?.label ?? ""}</strong>
    </p>
  );
}

type Filter = { readonly only: boolean; readonly setOnly: (only: boolean) => void };

const readingSpec = (machineId: string, container: string): ReadSpec<"R23", Reading | null> => ({
  reads: [{ op: "ndf_settings.list", item: { machine_id: machineId, place: container } }],
  snapshot: { kind: "ndf-settings", targetId: `${machineId}/${container}` },
  offline: "readable",
  returnTo: routePath("R23"),
  select: (parts) => rowsOf<Reading>(parts["ndf_settings.list"])[0] ?? null,
});

/** 所有PC 1 台の「PC だけ」の読み取りを、読み終えたら知らせる。読んでいる間は undefined */
function PcReader({ machineId, client, io, onRead }: { machineId: string; client: RouteClient<"R23">; io: ScreenIo; onRead: (machineId: string, reading: Reading | null | undefined) => void }) {
  const spec = useMemo(() => readingSpec(machineId, NDF_PC_PLACE), [machineId]);
  const read = useScreenRead(spec, client, io);
  useVisibleReload(read.reload, io);
  const value = valueOf(read);
  const settled = read.kind !== "loading";
  useEffect(() => onRead(machineId, settled ? value : undefined), [machineId, settled, value, onRead]);
  return null;
}

/**
 * ユーザーのスコープ（#1571）。値はどの PC でも同じ 1 つなので、所有PC もリポジトリも選ばせない。
 * 設定項目の定義は、自分の PC から届いたもののうち、いちばん新しい NDF のものを裏で使う。PC がオフラインでも、前に届いた定義を使う
 */
function UserSettings({ places, client, io, filter }: { places: readonly NdfPlace[]; client: RouteClient<"R23">; io: ScreenIo; filter: Filter }) {
  const [readings, setReadings] = useState<Readonly<Record<string, Reading | null | undefined>>>({});
  const onRead = useCallback((machineId: string, reading: Reading | null | undefined) => setReadings((before) => (before[machineId] === reading ? before : { ...before, [machineId]: reading })), []);
  const newest = newestReading(places.flatMap((p) => readings[p.machineId] ?? []));
  const settled = places.every((p) => readings[p.machineId] !== undefined);
  // 定義が 1 つも届いていなければ、読み取りを待てる PC の様子と次にすることを出す
  const place = newest === null ? (settled ? (places.find((p) => p.live) ?? places[0]) : undefined) : places.find((p) => p.machineId === newest.machine_id);
  return (
    <>
      {places.map((p) => (
        <PcReader key={p.machineId} machineId={p.machineId} client={client} io={io} onRead={onRead} />
      ))}
      {place === undefined ? <Loading /> : <PlaceSettings key={place.id} place={place} scope="user" client={client} io={io} filter={filter} drafts={{}} setDrafts={() => {}} />}
    </>
  );
}

type PlaceProps = { place: NdfPlace; scope: Scope; client: RouteClient<"R23">; io: ScreenIo; filter: Filter; drafts: Drafts; setDrafts: (next: Drafts) => void };

function PlaceSettings({ place, scope, client, io, filter, drafts, setDrafts }: PlaceProps) {
  const { t } = useI18n();
  const { machineId, container } = place;
  const spec = useMemo(() => readingSpec(machineId, container), [machineId, container]);
  const read = useScreenRead(spec, client, io);
  const { reload } = read;
  useVisibleReload(reload, io);
  const value = valueOf(read);
  const receivedAt = value?.received_at ?? null;
  const { changes, reload: reloadChanges } = useChanges(client, io, place, scope, receivedAt, reload);
  useVisibleReload(reloadChanges, io);
  const user = scope === "user";
  // 開いた時より前の値なら、PC が読み直すまで短い間隔で読む。ユーザーは nd-factory の値を出すので、定義が届いていれば待たない
  const [openedAt] = useState(() => io.clock.epochMs());
  const [gaveUp, setGaveUp] = useState(false);
  const waiting = io.online() && place.live && !gaveUp && (value === null || (!user && Date.parse(value.read_at) < openedAt - FRESH_MS) || (value.definitions === null && value.problem === null));
  const waitTick = useCallback(() => {
    if (io.clock.epochMs() - openedAt > WAIT_MAX_MS) setGaveUp(true);
    else reload();
  }, [reload, io, openedAt]);
  usePollWhile(waitTick, waiting, WAIT_RELOAD_MS, io);

  if (value === null) {
    if (read.kind === "loading") return <Loading />;
    if (read.kind === "offline") return <EmptyState kind="offlineNotCached" nextTo="/" />;
    if (read.kind !== "rows" && read.kind !== "empty") return <ErrorNotice code="unavailable" onRetry={reload} />;
    return (
      <div role="status" data-part="ndf-missing" data-state="empty">
        <p>{t(waiting ? "settings.ndf.missing.waiting" : user ? "settings.ndf.missing.user" : "settings.ndf.missing.none")}</p>
        {waiting ? null : <p className="nd-note">{t("settings.ndf.missing.help")}</p>}
      </div>
    );
  }
  const reloadAll = () => {
    reloadChanges();
    reload();
  };
  return (
    <div data-state="rows">
      {user ? (
        <p className="nd-note" data-part="ndf-read">
          {t("settings.ndf.user.definitions", { name: place.machineName, version: value.ndf_version ?? "" })}
        </p>
      ) : (
        <p className="nd-note" data-part="ndf-read">
          {value.ndf_version === null ? null : `${t("settings.ndf.version", { version: value.ndf_version })} ・ `}
          {t("settings.ndf.readAt")} <TimeText iso={value.read_at} mode="absolute" />（<TimeText iso={value.read_at} mode="relative" />）
          {waiting ? ` ・ ${t("settings.ndf.reloading")}` : null}
        </p>
      )}
      {user || (io.online() && place.live) ? null : <p data-part="ndf-old">{t("settings.ndf.old")}</p>}
      {user ? <p className="nd-note" data-part="ndf-user-note">{t("settings.ndf.user.note")}</p> : null}
      {user
        ? null
        : (value.undelivered ?? []).map(({ scope: at, text }) => (
            <p key={at} data-part="ndf-undelivered">
              {t("settings.ndf.undelivered", { scope: scopeName(t, at), text })}
            </p>
          ))}
      {(changes?.user_problems ?? []).map(({ machine_id, name, text }) => (
        <p key={machine_id} data-part="ndf-user-problem">
          {t("settings.ndf.userProblem", { name, text })}
        </p>
      ))}
      {value.problem === null ? (
        <Settings value={value} scope={scope} filter={filter} editing={{ client, io, place, receivedAt: value.received_at, changes, drafts, setDrafts, reload: reloadAll }} />
      ) : (
        <div data-part="ndf-problem" data-problem={value.problem.code}>
          <p>{t(PROBLEM_KEYS[value.problem.code])}</p>
          {value.problem.text === "" ? null : <p className="nd-note">{value.problem.text}</p>}
          {value.problem.code === "unsupported" && place.kind === "repository" && place.session === "running" ? <RestartSession client={client} io={io} place={place} /> : null}
        </div>
      )}
    </div>
  );
}

// 再開が要ると出す所から、同じ再起動を始める（session-restarts.md の「再起動」）。止めてから再開までは、サーバーと nd ランタイムが続ける
function RestartSession({ client, io, place }: { client: RouteClient<"R23">; io: ScreenIo; place: NdfPlace }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R23"), failed: "local.answer.actionFailed" });
  const restart = () => action.run("session_containers.restart", {}, { ids: { machine_id: place.machineId, session_id: place.container } }, "local.control.restartSent");
  return (
    <>
      <p>
        <Button variant="primary" data-control="restart" needsConnection={!io.online()} disabled={action.busy || action.note?.alert === false} onClick={restart}>
          {t("local.control.restart")}
        </Button>
      </p>
      <ActionNotes action={action} online={io.online()} />
      <AskDialog action={action} />
    </>
  );
}

function Settings({ value, scope, filter: { only, setOnly }, editing }: { value: Reading; scope: Scope; filter: Filter; editing: Editing }) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useSearchParams();
  const [query, setQuery] = useState("");
  // 検索で 1 件に絞れて開いた行。URL を書き換えない。react-router の setSearch は描いた時の URL から次を作るので、
  // スコープを切り替えた直後の入力で書くと、切り替えを上書きしてスコープが戻る
  const [found, setFound] = useState<string | null>(null);
  const open = found ?? search.get("key");
  const set = (name: string, next: string | null) =>
    setSearch(
      (before) => {
        const params = new URLSearchParams(before);
        if (next === null) params.delete(name);
        else params.set(name, next);
        return params;
      },
      { replace: true },
    );
  const all = useMemo(() => rowsOfReading(value, locale), [value, locale]);
  const { settable, placeReason } = useMemo(() => settableRows(all, scope, editing.place), [all, scope, editing.place]);
  const shownFor = (words: string) => {
    const matched = all.filter((row) => matchesQuery(row, words));
    return { matched, rows: only ? matched.filter((row) => settable.includes(row)) : matched };
  };
  const { matched, rows } = shownFor(query);
  const hidden = matched.length - rows.length;
  const { unknown, retired } = unusedKeysOf(value.unknown);
  // 検索で 1 件に絞れたら、その行を開いて値の欄を見せる（fewer-actions.md の N1）。開いた後は、ほかの行と同じく押して閉じられる
  const searchFor = (words: string) => {
    setQuery(words);
    const shown = shownFor(words).rows;
    if (words !== "" && shown.length === 1 && shown[0] !== undefined) setFound(shown[0].key);
  };
  const toggle = (key: string) => {
    setFound(null);
    set("key", open === key ? null : key);
  };
  return (
    <>
      <TextField label={t("settings.ndf.search")} value={query} onChange={searchFor} saved={query} />
      <label>
        <input type="checkbox" checked={only} onChange={(event) => setOnly(event.target.checked)} /> {t("settings.ndf.onlySettable", { scope: scopeName(t, scope) })}
      </label>
      <div role="status" data-part="ndf-count">
        {matched.length === 0 ? <p>{t("settings.ndf.noMatch")}</p> : null}
        {only && all.length > 0 && settable.length === 0 ? <p data-part="ndf-none-settable">{t(placeReason === null ? "settings.ndf.noneSettable" : BLOCKED_KEYS[placeReason], { scope: scopeName(t, scope) })}</p> : null}
        {only && rows.length > 0 ? (
          <p className="nd-note">
            {t("settings.ndf.shown", { count: rows.length })}
            {hidden === 0 ? null : ` ・ ${t("settings.ndf.hiddenMore", { count: hidden })}`}
          </p>
        ) : null}
        {rows.length === 0 && hidden > 0 ? <Button onClick={() => setOnly(false)}>{t("settings.ndf.hiddenOnly", { count: hidden })}</Button> : null}
      </div>
      {groupsOf(rows).map(({ group, rows: members }) => (
        <section key={group} aria-label={t("settings.ndf.group", { group })} data-ndf-group={group}>
          <h2>{group}</h2>
          <ul className="nd-settings-items">
            {members.map((row) => (
              <SettingItem key={row.key} row={row} scope={scope} editing={editing} open={open === row.key} onToggle={() => toggle(row.key)} />
            ))}
          </ul>
        </section>
      ))}
      {unknown.length === 0 ? null : (
        <section aria-label={t("settings.ndf.unknown.title")} data-part="ndf-unknown">
          <h2>{t("settings.ndf.unknown.title")}</h2>
          <p className="nd-note">{t("settings.ndf.unknown.lead")}</p>
          <ul>
            {unknown.map(({ key, scope: at, path }) => (
              <li key={`${at}/${key}`}>
                <code>{key}</code>
                <br />
                <span className="nd-note">{t("settings.ndf.unknown.row", { scope: scopeName(t, at), path: path ?? "" })}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {retired.length === 0 ? null : (
        <section aria-label={t("settings.ndf.retired.title")} data-part="ndf-retired">
          <h2>{t("settings.ndf.retired.title")}</h2>
          <p className="nd-note">{t("settings.ndf.retired.lead")}</p>
          <ul>
            {retired.map(({ key, path }) => (
              <li key={key}>
                <code>{key}</code>
                <br />
                <span className="nd-note">{t("settings.ndf.retired.row", { path: path ?? "" })}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {editing.changes === null ? null : <RecentChanges changes={editing.changes} editing={editing} rows={all} />}
      <DraftBar editing={editing} />
    </>
  );
}

function SettingItem({ row, scope, editing, open, onToggle }: { row: SettingRow; scope: Scope; editing: Editing; open: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const body = useId();
  const here = valueOfScope(row, scope);
  const latest = editing.changes === null ? undefined : latestChange(editing.changes, scope, row.key);
  return (
    <li className="nd-settings-item nd-ndf-item" data-ndf-key={row.key} data-scope={row.scope}>
      <button type="button" className="nd-settings-head" aria-expanded={open} aria-controls={body} onClick={onToggle}>
        <span className="nd-settings-name">
          <strong>{row.key}</strong>
          {row.description === "" ? null : <small className="nd-note">{row.description}</small>}
        </span>
        <span className="nd-ndf-value">
          {scope === "user" ? (
            <UserValue row={row} changes={editing.changes} />
          ) : (
            <>
              <span data-part="effective">{valueText(t, row, row.unit)}</span>
              <StatusBadge tone={row.scope === "default" ? "neutral" : "done"} text={t("settings.ndf.decided", { scope: scopeName(t, row.scope) })} />
              {here === null || row.scope === scope ? null : <small className="nd-note">{t("settings.ndf.here", { scope: scopeName(t, scope), value: valueText(t, here, row.unit) })}</small>}
            </>
          )}
          {latest === undefined || statusOf(latest, editing.receivedAt) === "done" ? null : <ChangeBadge change={latest} receivedAt={editing.receivedAt} />}
          {scope === "repo" ? <RepositoryBadge editing={editing} settingKey={row.key} /> : null}
        </span>
      </button>
      <div id={body} className="nd-settings-body" hidden={!open}>
        {open ? (
          <>
            {/* ユーザーでは、PC とリポジトリによって違う効いている値の表を出さない */}
            {scope === "user" ? null : <ScopeValues row={row} />}
            {/* スコープを選び直したら、別の欄として始める */}
            <ScopeEditor key={scope} row={row} scope={scope} editing={editing} />
          </>
        ) : null}
      </div>
    </li>
  );
}

/** ユーザーの値。無ければ「未設定」と既定の値。効いている値は PC とリポジトリによって違うので出さない（#1571） */
function UserValue({ row, changes }: { row: SettingRow; changes: Editing["changes"] }) {
  const { t } = useI18n();
  const value = userValueOf(row, changes);
  if (value !== null) return <span data-part="user-value">{valueText(t, { value }, row.unit)}</span>;
  const fallback = valueOfScope(row, "default");
  return (
    <span data-part="user-value" data-unset="true">
      {fallback === null ? t("settings.ndf.user.unset") : t("settings.ndf.user.unsetDefault", { value: valueText(t, fallback, row.unit) })}
    </span>
  );
}

function ScopeValues({ row }: { row: SettingRow }) {
  const { t } = useI18n();
  const reason = (code: string): string => {
    const key = REASON_KEYS[code];
    return key === undefined ? t("settings.ndf.reasons.other", { reason: code }) : t(key);
  };
  return (
    <>
      <table className="nd-ndf-table">
        <caption className="nd-visually-hidden">{t("settings.ndf.table.caption")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("settings.ndf.table.scope")}</th>
            <th scope="col">{t("settings.ndf.table.value")}</th>
            <th scope="col">{t("settings.ndf.table.note")}</th>
          </tr>
        </thead>
        <tbody>
          <tr data-effective="true">
            <th scope="row">{scopeName(t, row.scope)}</th>
            <td>{valueText(t, row, row.unit)}</td>
            <td>
              <strong>{t("settings.ndf.table.effective")}</strong>
              {row.merged.length < 2 ? null : <p>{t("settings.ndf.table.merged", { scopes: row.merged.map((s) => scopeName(t, s)).join("・") })}</p>}
              <Path path={row.path} />
            </td>
          </tr>
          {row.unused.map((unused, index) => (
            <tr key={`${unused.scope}/${index}`}>
              <th scope="row">{scopeName(t, unused.scope)}</th>
              <td>{valueText(t, unused, row.unit)}</td>
              <td>
                {reason(unused.reason)}
                <Path path={unused.path} />
              </td>
            </tr>
          ))}
          {row.empty.map(({ scope, allowed }) => (
            <tr key={scope}>
              <th scope="row">{scopeName(t, scope)}</th>
              <td>—</td>
              <td className="nd-note">{t(allowed ? "settings.ndf.table.unset" : "settings.ndf.table.notAllowed")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {row.omitted === "command" ? <p className="nd-note">{t("settings.ndf.classes.command")}</p> : null}
      {row.pending ? <p className="nd-note">{t("settings.ndf.pending")}</p> : null}
    </>
  );
}

const Path = ({ path }: { path: string | null }) =>
  path === null ? null : (
    <>
      <br />
      <code>{path}</code>
    </>
  );

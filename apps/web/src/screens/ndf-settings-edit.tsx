import type { NdfHostScope, NdfSettingRule } from "@nd-factory/contracts/rows/local";
import { ndfSettingRefusal } from "@nd-factory/core/ndf-setting";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type Tone } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { scopeName } from "./ndf-settings-scope.ts";
import { type Blocked, blockedOf, type Change, changesAt, type Changes, type ChangeStatus, choicesOf, currentOf, draftOf, type Drafts, jsonOfDraft, latestChange, latestPull, type NdfPlace, type Pull, pullStatusOf, type PullStatus, rangeText, repositoryValueOf, type Scope, type SettingRow, statusOf, valueOfScope, valueText, withDraft } from "./ndf-settings-view.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// ndf設定の変更（#752。detail/ndf-settings.md の「変更の画面」）。1 つのキーを、ユーザー・所有PC・コンテナのスコープで追加・変更・削除する。
// リポジトリのスコープの変更は、画面の中にためてから、まとめて 1 つの Pull Request にする。
// 入力欄は NDF の定義の形から作り、変えられるかと値の形は、API・nd ランタイムと同じ規則（core の ndf-setting.ts）で見る

const STATUS: Readonly<Record<ChangeStatus, { tone: Tone; key: MessageKey }>> = {
  waiting: { tone: "pending", key: "settings.ndf.changes.status.waiting" },
  done: { tone: "done", key: "settings.ndf.changes.status.done" },
  conflict: { tone: "failed", key: "settings.ndf.changes.status.conflict" },
  failed: { tone: "failed", key: "settings.ndf.changes.status.failed" },
  withdrawn: { tone: "neutral", key: "settings.ndf.changes.status.withdrawn" },
  expired: { tone: "stopped", key: "settings.ndf.changes.status.expired" },
};
const PULL_STATUS: Readonly<Record<PullStatus, { tone: Tone; key: MessageKey }>> = {
  waiting: { tone: "pending", key: "settings.ndf.pulls.status.waiting" },
  open: { tone: "pending", key: "settings.ndf.pulls.status.open" },
  merged: { tone: "done", key: "settings.ndf.pulls.status.merged" },
  closed: { tone: "neutral", key: "settings.ndf.pulls.status.closed" },
  unchanged: { tone: "neutral", key: "settings.ndf.pulls.status.unchanged" },
  conflict: { tone: "failed", key: "settings.ndf.pulls.status.conflict" },
  failed: { tone: "failed", key: "settings.ndf.pulls.status.failed" },
  withdrawn: { tone: "neutral", key: "settings.ndf.pulls.status.withdrawn" },
  expired: { tone: "stopped", key: "settings.ndf.pulls.status.expired" },
};
// 済んだ変更は、行には出さず、最近の変更にだけ出す
const PULL_OVER: ReadonlySet<PullStatus> = new Set(["merged", "closed", "unchanged"]);
const PULL_PROBLEMS: Readonly<Record<NonNullable<Pull["problem"]>, MessageKey>> = {
  github_login_required: "settings.ndf.pulls.problems.github_login_required",
  repo_not_writable: "settings.ndf.pulls.problems.repo_not_writable",
  repo_not_allowed: "settings.ndf.pulls.problems.repo_not_allowed",
  clone_failed: "settings.ndf.pulls.problems.clone_failed",
  push_refused: "settings.ndf.pulls.problems.push_refused",
  setting_refused: "settings.ndf.pulls.problems.setting_refused",
  pull_request_failed: "settings.ndf.pulls.problems.pull_request_failed",
};
export const BLOCKED_KEYS: Readonly<Record<Blocked, MessageKey>> = {
  unknown: "settings.ndf.edit.blocked.unknown",
  notAllowed: "settings.ndf.edit.blocked.notAllowed",
  noContainer: "settings.ndf.edit.blocked.noContainer",
  noRepository: "settings.ndf.edit.blocked.noRepository",
  managed: "settings.ndf.edit.blocked.managed",
  pending: "settings.ndf.edit.blocked.pending",
  runtime: "settings.ndf.edit.blocked.runtime",
  runtimeContainer: "settings.ndf.edit.blocked.runtimeContainer",
  runtimeRepository: "settings.ndf.edit.blocked.runtimeRepository",
  class: "settings.ndf.edit.blocked.class",
  form: "settings.ndf.edit.blocked.form",
};
// そのスコープの値が、どこまで効くか
const REACH_KEYS: Readonly<Record<NdfHostScope, MessageKey>> = {
  user: "settings.ndf.edit.wide",
  pc: "settings.ndf.edit.pc",
  container: "settings.ndf.edit.container",
};

// 反映を待つ間の、読み直しの間隔と長さ。過ぎたら、ほかの値と同じ間隔に戻す
const WAIT_RELOAD_MS = 3_000;
const WAIT_MAX_MS = 180_000;

export type Editing = {
  readonly client: RouteClient<"R23">;
  readonly io: ScreenIo;
  readonly place: NdfPlace;
  // サーバーが、この場所の値を最後に受けた時刻
  readonly receivedAt: string;
  // まだ読めていなければ null
  readonly changes: Changes | null;
  // まだ Pull Request にしていない、リポジトリの変更。画面を開いている間だけ持つ
  readonly drafts: Drafts;
  readonly setDrafts: (next: Drafts) => void;
  readonly reload: () => void;
};

/** ユーザーの設定の正本と、最近の変更。反映を待つ変更がある間は、`reloadValues` と一緒に短い間隔で読み直す */
export function useChanges(client: RouteClient<"R23">, io: ScreenIo, place: NdfPlace, receivedAt: string | null, reloadValues: () => void): { changes: Changes | null; reload: () => void } {
  const { machineId, live } = place;
  const spec = useMemo(
    (): ReadSpec<"R23", Changes | null> => ({
      reads: [{ op: "ndf_setting_changes.get", item: { machine_id: machineId } }],
      offline: "unreadable",
      returnTo: routePath("R23"),
      select: (parts) => {
        return (parts["ndf_setting_changes.get"] ?? null) as Changes | null;
      },
    }),
    [machineId],
  );
  const read = useScreenRead(spec, client, io);
  const { reload } = read;
  const all = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const changes = useMemo(() => (all === null ? null : changesAt(all, place)), [all, place]);
  const isNew = (c: Change | Pull): boolean => io.clock.epochMs() - Date.parse(c.created_at) < WAIT_MAX_MS;
  const waiting = live && io.online() && receivedAt !== null && changes !== null && (changes.changes.some((c) => statusOf(c, receivedAt) === "waiting" && isNew(c)) || changes.pulls.some((p) => pullStatusOf(p) === "waiting" && isNew(p)));
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      reload();
      reloadValues();
    }, WAIT_RELOAD_MS);
    return () => window.clearInterval(timer);
  }, [waiting, reload, reloadValues]);
  return { changes, reload };
}

export function ChangeBadge({ change, receivedAt }: { change: Change; receivedAt: string }) {
  const { tone, key } = STATUS[statusOf(change, receivedAt)];
  return <StatusBadge tone={tone} labelKey={key} />;
}

/** 行に出す、リポジトリの変更の印。無ければ null */
export function RepositoryBadge({ editing, settingKey }: { editing: Editing; settingKey: string }) {
  const { t } = useI18n();
  if (settingKey in editing.drafts) return <StatusBadge tone="neutral" text={t("settings.ndf.repo.draft")} />;
  const pull = editing.changes === null ? undefined : latestPull(editing.changes, settingKey);
  return pull === undefined || PULL_OVER.has(pullStatusOf(pull)) ? null : <PullBadge pull={pull} />;
}

function PullBadge({ pull }: { pull: Pull }) {
  const { tone, key } = PULL_STATUS[pullStatusOf(pull)];
  return <StatusBadge tone={tone} labelKey={key} />;
}

/** 選んだスコープの値の欄。変えられなければ、理由を出す */
export function ScopeEditor({ row, scope, editing }: { row: SettingRow; scope: Scope; editing: Editing }) {
  const { t } = useI18n();
  const blocked = blockedOf(row, scope, editing.place, editing.changes);
  const rule = row.definition?.rule;
  if (blocked !== null || rule === undefined) {
    return (
      <div data-part="ndf-blocked" data-blocked={blocked ?? "form"}>
        <p className="nd-note">{t(BLOCKED_KEYS[blocked ?? "form"], { scope: scopeName(t, scope) })}</p>
        {blocked === "managed" ? <Link to={`${routePath("R19")}?machine=${editing.place.machineId}&item=limits`}>{t("settings.ndf.edit.concurrency")}</Link> : null}
      </div>
    );
  }
  if (editing.changes === null) return editing.io.online() ? <p className="nd-note">{t("settings.ndf.edit.unavailable")}</p> : <p className="nd-note">{t("common.needsConnection")}</p>;
  if (scope === "repo") return <RepositoryEditor row={row} rule={rule} editing={editing} changes={editing.changes} />;
  return <Editor row={row} scope={scope} rule={rule} editing={editing} changes={editing.changes} />;
}

function Editor({ row, scope, rule, editing, changes }: { row: SettingRow; scope: NdfHostScope; rule: NdfSettingRule; editing: Editing; changes: Changes }) {
  const { t } = useI18n();
  const { client, io, place: { machineId, container }, receivedAt, reload } = editing;
  const action = useSettingsAction(client, io, { returnTo: routePath("R23"), failed: "screens.me.failed", reload });
  const [removing, setRemoving] = useState(false);
  const online = io.online();
  const current = currentOf(row, scope, changes, receivedAt);
  const latest = latestChange(changes, scope, row.key);
  const status = latest === undefined ? null : statusOf(latest, receivedAt);
  const show = (value: string): string => valueText(t, { value }, row.unit);
  const send = (value: string | null, expected: string | null) =>
    action.run("ndf_setting_changes.create", { value }, { ids: { machine_id: machineId, ...(scope === "container" ? { place: container } : {}), scope, key: row.key }, check: { expected } }, value === null ? "settings.ndf.edit.removed" : "settings.ndf.edit.saved");
  const inFile = valueOfScope(row, scope)?.value ?? null;
  return (
    <section className="nd-ndf-edit" data-part="ndf-edit">
      <h3>{t("settings.ndf.edit.title", { scope: scopeName(t, scope) })}</h3>
      <p className="nd-note">{t(REACH_KEYS[scope])}</p>
      {scope === "user" && status !== "waiting" && current === null && inFile !== null ? <p data-part="ndf-file-only">{t("settings.ndf.edit.fileOnly", { value: show(inFile) })}</p> : null}
      {row.scope === scope || row.scope === "default" ? null : <p data-part="ndf-other-scope">{t("settings.ndf.edit.other", { scope: scopeName(t, row.scope) })}</p>}
      {latest === undefined || status === "done" ? null : (
        <div role="status" data-part="ndf-change">
          <ChangeLine change={latest} receivedAt={receivedAt} unit={row.unit} />
          {latest.state === "pending" ? (
            <Button needsConnection={!online} disabled={action.busy} onClick={() => action.run("ndf_setting_changes.withdraw", {}, { ids: { machine_id: machineId, change_id: latest.change_id } }, "settings.ndf.edit.withdrawn")}>
              {t("settings.ndf.edit.withdraw")}
            </Button>
          ) : null}
          {latest.state === "conflict" ? (
            <>
              <p>{t("settings.ndf.edit.conflict", { current: latest.current === null ? t("settings.ndf.table.unset") : show(latest.current), value: latest.value === null ? t("settings.ndf.table.unset") : show(latest.value) })}</p>
              <Button needsConnection={!online} disabled={action.busy} onClick={() => send(latest.value, latest.current)}>
                {latest.value === null ? t("settings.ndf.edit.redoRemove") : t("settings.ndf.edit.redo", { value: show(latest.value) })}
              </Button>
            </>
          ) : null}
        </div>
      )}
      <ActionNotes action={action} online={online} />
      {/* 値が変わったら、欄もその値から始める */}
      <ValueForm key={current} rule={rule} unit={row.unit} current={current} busy={action.busy} online={online} refuses={(value) => ndfSettingRefusal(row.definition, scope, value) !== null} onSave={(value) => send(value, current)} onRemove={() => setRemoving(true)} />
      <RemoveDialog open={removing} row={row} scope={scope} unknown={status === "waiting"} onConfirm={() => send(null, current)} onClose={() => setRemoving(false)} />
      <AskDialog action={action} />
    </section>
  );
}

/** 消す前に、次に効く値と決めるスコープを見せる。分からなければ `unknown` */
function RemoveDialog({ open, row, scope, unknown, onConfirm, onClose }: { open: boolean; row: SettingRow; scope: Scope; unknown: boolean; onConfirm: () => void; onClose: () => void }) {
  const { t } = useI18n();
  const next = unknown ? undefined : row.after_removal?.find((a) => a.removed === scope);
  return (
    <ConfirmDialog
      open={open}
      danger
      title={t("settings.ndf.edit.removeTitle", { scope: scopeName(t, scope) })}
      body={next === undefined ? t("settings.ndf.edit.removeUnknown", { key: row.key }) : t("settings.ndf.edit.removeNext", { key: row.key, scope: scopeName(t, next.scope), value: valueText(t, next, row.unit) })}
      confirmLabel={t("settings.ndf.edit.remove")}
      onConfirm={() => {
        onClose();
        onConfirm();
      }}
      onClose={onClose}
    />
  );
}

/** リポジトリの値の欄。ここでは変更に加えるだけで、まとめて Pull Request にするのは DraftBar */
function RepositoryEditor({ row, rule, editing, changes }: { row: SettingRow; rule: NdfSettingRule; editing: Editing; changes: Changes }) {
  const { t } = useI18n();
  const { place, drafts, setDrafts } = editing;
  const [removing, setRemoving] = useState(false);
  const base = repositoryValueOf(row, changes);
  const draft = drafts[row.key];
  const current = draft === undefined ? base : draft.value;
  const latest = latestPull(changes, row.key);
  const status = latest === undefined ? null : pullStatusOf(latest);
  const wanted = latest?.changes.find((c) => c.key === row.key)?.value ?? null;
  const conflict = latest?.conflicts.find((c) => c.key === row.key);
  const show = (value: string | null): string => (value === null ? t("settings.ndf.table.unset") : valueText(t, { value }, row.unit));
  const put = (value: string | null, expected: string | null) => setDrafts(withDraft(drafts, row.key, value, expected));
  // 作れなかった変更は、値を打ち直さずにもう一度加えられる
  const again = latest !== undefined && (status === "conflict" || status === "failed" || status === "expired");
  return (
    <section className="nd-ndf-edit" data-part="ndf-edit">
      <h3>{t("settings.ndf.edit.title", { scope: scopeName(t, "repo") })}</h3>
      <p className="nd-note">{t("settings.ndf.repo.lead", { repository: place.repository?.name ?? "" })}</p>
      {row.scope === "repo" || row.scope === "default" ? null : <p data-part="ndf-other-scope">{t("settings.ndf.edit.other", { scope: scopeName(t, row.scope) })}</p>}
      {latest === undefined || status === null || PULL_OVER.has(status) || draft !== undefined ? null : (
        <div role="status" data-part="ndf-change">
          <p>
            <PullBadge pull={latest} /> {wanted === null ? t("settings.ndf.repo.removing") : t("settings.ndf.repo.setting", { value: show(wanted) })} <PullLink pull={latest} />
          </p>
          <PullProblem pull={latest} />
          {conflict === undefined ? null : <p>{t("settings.ndf.edit.conflict", { current: show(conflict.current), value: show(wanted) })}</p>}
          {again ? <Button onClick={() => put(wanted, conflict === undefined ? base : conflict.current)}>{t("settings.ndf.repo.again")}</Button> : null}
        </div>
      )}
      {draft === undefined ? null : (
        <div role="status" data-part="ndf-draft">
          <p>{draft.value === null ? t("settings.ndf.repo.draftRemove") : t("settings.ndf.repo.draftSet", { value: show(draft.value) })}</p>
          <Button onClick={() => put(draft.expected, draft.expected)}>{t("settings.ndf.repo.undo")}</Button>
        </div>
      )}
      <ValueForm key={current} rule={rule} unit={row.unit} current={current} busy={false} online saveKey="settings.ndf.repo.add" refuses={(value) => ndfSettingRefusal(row.definition, "repo", value) !== null} onSave={(value) => put(value, draft === undefined ? base : draft.expected)} onRemove={() => setRemoving(true)} />
      <RemoveDialog open={removing} row={row} scope="repo" unknown={base !== (valueOfScope(row, "repo")?.value ?? null)} onConfirm={() => put(null, draft === undefined ? base : draft.expected)} onClose={() => setRemoving(false)} />
    </section>
  );
}

/** ためたリポジトリの変更を、まとめて 1 つの Pull Request にする */
export function DraftBar({ editing }: { editing: Editing }) {
  const { t } = useI18n();
  const { client, io, place: { machineId, container, repository }, drafts, setDrafts, reload } = editing;
  const action = useSettingsAction(client, io, { returnTo: routePath("R23"), failed: "screens.me.failed", reload });
  const online = io.online();
  const changes = Object.entries(drafts).map(([key, { value, expected }]) => ({ key, value, expected }));
  if (repository === null) return null;
  return (
    <section aria-label={t("settings.ndf.repo.bar")} data-part="ndf-drafts" className={changes.length === 0 ? undefined : "nd-ndf-drafts"}>
      <ActionNotes action={action} online={online} />
      {changes.length === 0 ? null : (
        <>
          <strong>{t("settings.ndf.repo.count", { count: changes.length })}</strong>
          <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={() => action.run("ndf_setting_pulls.create", { changes }, { ids: { project_id: repository.projectId, machine_id: machineId, place: container } }, "settings.ndf.repo.created", () => setDrafts({}))}>
            {t("settings.ndf.repo.create")}
          </Button>
        </>
      )}
      <AskDialog action={action} />
    </section>
  );
}

const PullLink = ({ pull: { number, repository } }: { pull: Pull }) =>
  number === null ? null : (
    <a href={`https://github.com/${repository}/pull/${number}`} target="_blank" rel="noopener noreferrer">
      {`#${number}`}
    </a>
  );

function PullProblem({ pull: { problem, text } }: { pull: Pull }) {
  const { t } = useI18n();
  return (
    <>
      {problem === null ? null : <p>{t(PULL_PROBLEMS[problem])}</p>}
      {text === "" ? null : <p className="nd-note nd-ndf-reason">{text}</p>}
    </>
  );
}

type FormProps = { rule: NdfSettingRule; unit: string | null; current: string | null; busy: boolean; online: boolean; saveKey?: MessageKey; refuses: (value: string) => boolean; onSave: (value: string) => void; onRemove: () => void };
function ValueForm({ rule, unit, current, busy, online, saveKey = "settings.ndf.edit.save", refuses, onSave, onRemove }: FormProps) {
  const { t } = useI18n();
  const saved = draftOf(rule, current);
  const [draft, setDraft] = useState(saved);
  const [invalid, setInvalid] = useState(false);
  const choices = choicesOf(rule);
  const label = unit === null ? t("settings.ndf.edit.field") : t("settings.ndf.edit.fieldUnit", { unit });
  const range = rangeText(t, rule);
  const change = (text: string) => {
    setDraft(text);
    setInvalid(false);
  };
  const save = () => {
    const value = jsonOfDraft(rule, draft);
    if (value === null || refuses(value)) setInvalid(true);
    else onSave(value);
  };
  return (
    <>
      {choices === null ? (
        <TextField label={label} value={draft} onChange={change} saved={saved} {...(invalid ? { errorKey: "settings.ndf.edit.invalid" as const } : {})} />
      ) : (
        <SelectField label={label} value={draft} options={[...(current === null ? [{ value: "", label: t("settings.ndf.edit.choose") }] : []), ...choices.map((value) => ({ value, label: valueText(t, { value }, null) }))]} onChange={change} />
      )}
      {range === "" ? null : <p className="nd-note">{range}</p>}
      <p className="nd-ndf-actions">
        <Button variant="primary" needsConnection={!online} disabled={busy || draft === saved} onClick={save}>
          {t(saveKey)}
        </Button>
        {current === null ? null : (
          <Button needsConnection={!online} disabled={busy} onClick={onRemove}>
            {t("settings.ndf.edit.remove")}
          </Button>
        )}
      </p>
    </>
  );
}

function ChangeLine({ change, receivedAt, unit }: { change: Change; receivedAt: string; unit: string | null }) {
  const { t } = useI18n();
  const words = { scope: scopeName(t, change.scope), key: change.key };
  return (
    <p>
      <ChangeBadge change={change} receivedAt={receivedAt} /> {change.value === null ? t("settings.ndf.changes.remove", words) : t("settings.ndf.changes.set", { ...words, value: valueText(t, { value: change.value }, unit) })}
      {change.delivered === null ? null : ` ・ ${t("settings.ndf.changes.count", { done: change.delivered.done, total: change.delivered.total })}`}
      {change.text === "" ? null : (
        <>
          <br />
          <span className="nd-note">{change.text}</span>
        </>
      )}
    </p>
  );
}

/** 最近 30 日の変更と結果 */
export function RecentChanges({ changes, editing, rows }: { changes: Changes; editing: Editing; rows: readonly SettingRow[] }) {
  const { t } = useI18n();
  const { client, io, place: { machineId }, receivedAt, reload } = editing;
  const action = useSettingsAction(client, io, { returnTo: routePath("R23"), failed: "screens.me.failed", reload });
  const unitOf = new Map(rows.map((row) => [row.key, row.unit]));
  return (
    <section aria-label={t("settings.ndf.changes.title")} data-part="ndf-changes">
      <h2>{t("settings.ndf.changes.title")}</h2>
      <p className="nd-note">{t("settings.ndf.changes.lead")}</p>
      {changes.changes.length + changes.pulls.length === 0 ? <p>{t("settings.ndf.changes.none")}</p> : null}
      <ul>
        {changes.changes.map((change) => (
          <li key={change.change_id} data-change={change.change_id}>
            <ChangeLine change={change} receivedAt={receivedAt} unit={unitOf.get(change.key) ?? null} />
            <span className="nd-note">
              <TimeText iso={change.created_at} mode="absolute" />
            </span>
          </li>
        ))}
      </ul>
      {changes.pulls.length === 0 ? null : (
        <>
          <h3>{t("settings.ndf.pulls.title")}</h3>
          <ActionNotes action={action} online={io.online()} />
          <ul data-part="ndf-pulls">
            {changes.pulls.map((pull) => (
              <li key={pull.change_id} data-change={pull.change_id}>
                <p>
                  <PullBadge pull={pull} /> <PullLink pull={pull} />
                </p>
                <ul>
                  {pull.changes.map(({ key, value }) => (
                    <li key={key}>{value === null ? t("settings.ndf.pulls.remove", { key }) : t("settings.ndf.pulls.set", { key, value: valueText(t, { value }, unitOf.get(key) ?? null) })}</li>
                  ))}
                </ul>
                <PullProblem pull={pull} />
                {pull.state === "pending" ? (
                  <Button needsConnection={!io.online()} disabled={action.busy} onClick={() => action.run("ndf_setting_changes.withdraw", {}, { ids: { machine_id: machineId, change_id: pull.change_id } }, "settings.ndf.edit.withdrawn")}>
                    {t("settings.ndf.edit.withdraw")}
                  </Button>
                ) : null}
                <span className="nd-note">
                  <TimeText iso={pull.created_at} mode="absolute" />
                </span>
              </li>
            ))}
          </ul>
          <AskDialog action={action} />
        </>
      )}
    </section>
  );
}

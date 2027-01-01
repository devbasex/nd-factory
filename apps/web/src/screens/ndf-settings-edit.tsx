import type { NdfPcFileScope, NdfSettingRule } from "@nd-factory/contracts/rows/local";
import { ndfSettingRefusal } from "@nd-factory/core/ndf-setting";
import { SESSION_DOCKERFILE_PATH } from "@nd-factory/core/session-dockerfile";
import { useCallback, useMemo, useState } from "react";
import { Link } from "react-router";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { authSetupPath, routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type Tone } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { scopeName } from "./ndf-settings-scope.ts";
import { type Blocked, blockedOf, type Change, changesAt, type Changes, type ChangeStatus, choicesOf, currentOf, draftOf, type Drafts, jsonOfDraft, latestChange, latestPull, type NdfPlace, type Pull, pullStatusOf, type PullStatus, rangeText, repositoryValueOf, type Scope, type SettingRow, statusOf, valueOfScope, valueText, withDraft } from "./ndf-settings-view.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { usePollWhile } from "./shared/poll.ts";
import { OfflineNote, ReasonStep } from "./shared/refusal-next-step.tsx";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// ndf設定の変更（#752。detail/ndf-settings.md の「値の変更」）。1 つのキーを、ユーザー・所有PC・コンテナのスコープで追加・変更・削除する。
// リポジトリのスコープの変更は、フロントの中にためてから、まとめて 1 つの Pull Request にする。1 件だけなら、値の横の「Pull Request を作成」で 1 回で出す。
// 値の削除は戻せるので確認を出さず、次に効く値をボタンの横に書き、結果の知らせに「元に戻す」を出す（fewer-actions.md の N2・N3）。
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
  noRepository: "settings.ndf.edit.blocked.noRepository",
  managed: "settings.ndf.edit.blocked.managed",
  pending: "settings.ndf.edit.blocked.pending",
  runtime: "settings.ndf.edit.blocked.runtime",
  runtimeRepository: "settings.ndf.edit.blocked.runtimeRepository",
  class: "settings.ndf.edit.blocked.class",
  form: "settings.ndf.edit.blocked.form",
};
// そのスコープの値が、どこまで効くか
const REACH_KEYS: Readonly<Record<NdfPcFileScope, MessageKey>> = {
  user: "settings.ndf.edit.wide",
  pc: "settings.ndf.edit.pc",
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
  // まだ Pull Request にしていない、リポジトリの変更。ページを開いている間だけ持つ
  readonly drafts: Drafts;
  readonly setDrafts: (next: Drafts) => void;
  readonly reload: () => void;
};

/** ユーザーの設定の正本と、最近の変更。反映を待つ変更がある間は、`reloadValues` と一緒に短い間隔で読み直す */
export function useChanges(client: RouteClient<"R23">, io: ScreenIo, place: NdfPlace, scope: Scope, receivedAt: string | null, reloadValues: () => void): { changes: Changes | null; reload: () => void } {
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
  const changes = useMemo(() => (all === null ? null : changesAt(all, place, scope)), [all, place, scope]);
  const isNew = (c: Change | Pull): boolean => io.clock.epochMs() - Date.parse(c.created_at) < WAIT_MAX_MS;
  const waiting = live && io.online() && receivedAt !== null && changes !== null && (changes.changes.some((c) => statusOf(c, receivedAt) === "waiting" && isNew(c)) || changes.pulls.some((p) => pullStatusOf(p) === "waiting" && isNew(p)));
  const reloadBoth = useCallback(() => {
    reload();
    reloadValues();
  }, [reload, reloadValues]);
  usePollWhile(reloadBoth, waiting, WAIT_RELOAD_MS, io);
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

export function PullBadge({ pull }: { pull: Pull }) {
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
        {blocked === "runtime" || blocked === "runtimeRepository" ? <ReasonStep reason="runtime_outdated" machineId={editing.place.machineId} /> : null}
        {blocked === "managed" ? <Link to={`${routePath("R19")}?machine=${editing.place.machineId}&item=limits`}>{t("settings.ndf.edit.concurrency")}</Link> : null}
      </div>
    );
  }
  if (editing.changes === null) return editing.io.online() ? <p className="nd-note">{t("settings.ndf.edit.unavailable")}</p> : <p className="nd-note">{t("common.needsConnection")}</p>;
  if (scope === "repo") return <RepositoryEditor row={row} rule={rule} editing={editing} changes={editing.changes} />;
  return <Editor row={row} scope={scope} rule={rule} editing={editing} changes={editing.changes} />;
}

function Editor({ row, scope, rule, editing, changes }: { row: SettingRow; scope: NdfPcFileScope; rule: NdfSettingRule; editing: Editing; changes: Changes }) {
  const { t } = useI18n();
  const { client, io, place: { machineId }, receivedAt, reload } = editing;
  const action = useSettingsAction(client, io, { returnTo: routePath("R23"), failed: "screens.me.failed", reload });
  // 削除する前の値。削除が確定してから次の操作をするまで、知らせに「元に戻す」を出す
  const [undo, setUndo] = useState<string | null>(null);
  const online = io.online();
  const current = currentOf(row, scope, changes, receivedAt);
  const latest = latestChange(changes, scope, row.key);
  const status = latest === undefined ? null : statusOf(latest, receivedAt);
  const show = (value: string): string => valueText(t, { value }, row.unit);
  const send = (value: string | null, expected: string | null, onConfirmed?: () => void) => {
    setUndo(null);
    action.run("ndf_setting_changes.create", { value }, { ids: { machine_id: machineId, scope, key: row.key }, check: { expected } }, value === null ? "settings.ndf.edit.removed" : "settings.ndf.edit.saved", onConfirmed);
  };
  // 戻す処理は、消す前の値を保存し直す 1 回だけにする
  const remove = () => {
    if (current === null) return;
    const before = current;
    send(null, current, () => setUndo(before));
  };
  const inFile = valueOfScope(row, scope)?.value ?? null;
  return (
    <section className="nd-ndf-edit" data-part="ndf-edit">
      <h3>{t("settings.ndf.edit.title", { scope: scopeName(t, scope) })}</h3>
      <p className="nd-note">{t(REACH_KEYS[scope])}</p>
      {scope === "user" && status !== "waiting" && current === null && inFile !== null ? <p data-part="ndf-file-only">{t("settings.ndf.edit.fileOnly", { value: show(inFile) })}</p> : null}
      {/* ユーザーでは、効いている値が PC とリポジトリによって違うので、ほかのスコープの値を添えない（#1571） */}
      {scope === "user" || row.scope === scope || row.scope === "default" ? null : <p data-part="ndf-other-scope">{t("settings.ndf.edit.other", { scope: scopeName(t, row.scope) })}</p>}
      {latest === undefined || status === "done" ? null : (
        <div role="status" data-part="ndf-change">
          <ChangeLine change={latest} receivedAt={receivedAt} unit={row.unit} />
          {status === "waiting" && scope === "pc" ? <OfflineNote machineId={machineId} /> : null}
          {latest.state === "pending" ? (
            <Button
              needsConnection={!online}
              disabled={action.busy}
              onClick={() => {
                setUndo(null);
                action.run("ndf_setting_changes.withdraw", {}, { ids: { machine_id: machineId, change_id: latest.change_id } }, "settings.ndf.edit.withdrawn");
              }}
            >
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
      {undo === null ? null : (
        <p data-part="ndf-undo">
          <Button needsConnection={!online} disabled={action.busy} onClick={() => send(undo, current)}>
            {t("settings.ndf.edit.undo")}
          </Button>
        </p>
      )}
      {/* 値が変わったら、欄もその値から始める */}
      <ValueForm key={current} rule={rule} unit={row.unit} current={current} busy={action.busy} online={online} refuses={(value) => ndfSettingRefusal(row.definition, scope, value) !== null} onSave={(value) => send(value, current)} onRemove={remove} removeNote={removeNoteOf(t, row, scope, status === "waiting")} />
      <AskDialog action={action} />
    </section>
  );
}

/** 削除のボタンの横に、いつも書く次に効く値と決めるスコープ。分からなければ `unknown` */
function removeNoteOf(t: ReturnType<typeof useI18n>["t"], row: SettingRow, scope: Scope, unknown: boolean): string {
  // ユーザーの値を消した後に効く値は、PC とリポジトリによって違うので、1 つを挙げない（#1571）
  if (scope === "user") return t("settings.ndf.edit.removeUser");
  const next = unknown ? undefined : row.after_removal?.find((a) => a.removed === scope);
  return next === undefined ? t("settings.ndf.edit.removeUnknown") : t("settings.ndf.edit.removeNext", { scope: scopeName(t, next.scope), value: valueText(t, next, row.unit) });
}

/** まだ終わっていない Pull Request が、この値をどう変えるか。作れなかった変更は、値を打ち直さずにもう一度加えられる */
function PullChange({ row, pull, base, machineId, onAgain }: { row: SettingRow; pull: Pull; base: string | null; machineId: string; onAgain: (value: string | null, expected: string | null) => void }) {
  const { t } = useI18n();
  const status = pullStatusOf(pull);
  if (PULL_OVER.has(status)) return null;
  const wanted = pull.changes.find((c) => c.key === row.key)?.value ?? null;
  const conflict = pull.conflicts.find((c) => c.key === row.key);
  const show = (value: string | null): string => (value === null ? t("settings.ndf.table.unset") : valueText(t, { value }, row.unit));
  return (
    <div role="status" data-part="ndf-change">
      <p>
        <PullBadge pull={pull} /> {wanted === null ? t("settings.ndf.repo.removing") : t("settings.ndf.repo.setting", { value: show(wanted) })} <PullLink pull={pull} />
      </p>
      <PullProblem pull={pull} machineId={machineId} />
      {status === "waiting" ? <OfflineNote machineId={machineId} /> : null}
      {conflict === undefined ? null : <p>{t("settings.ndf.edit.conflict", { current: show(conflict.current), value: show(wanted) })}</p>}
      {status === "conflict" || status === "failed" || status === "expired" ? <Button onClick={() => onAgain(wanted, conflict === undefined ? base : conflict.current)}>{t("settings.ndf.repo.again")}</Button> : null}
    </div>
  );
}

/** リポジトリの値の欄。値を変更に加えるか、ためた変更と一緒にその場で Pull Request にする。ためた変更だけを出すのは DraftBar */
function RepositoryEditor({ row, rule, editing, changes }: { row: SettingRow; rule: NdfSettingRule; editing: Editing; changes: Changes }) {
  const { t } = useI18n();
  const { place, drafts, setDrafts } = editing;
  const pulls = usePullCreate(editing);
  const base = repositoryValueOf(row, changes);
  const draft = drafts[row.key];
  const current = draft === undefined ? base : draft.value;
  const latest = latestPull(changes, row.key);
  const put = (value: string | null, expected: string | null) => setDrafts(withDraft(drafts, row.key, value, expected));
  const expected = draft === undefined ? base : draft.expected;
  return (
    <section className="nd-ndf-edit" data-part="ndf-edit">
      <h3>{t("settings.ndf.edit.title", { scope: scopeName(t, "repo") })}</h3>
      <p className="nd-note">{t("settings.ndf.repo.lead", { repository: place.repository?.name ?? "" })}</p>
      {row.scope === "repo" || row.scope === "default" ? null : <p data-part="ndf-other-scope">{t("settings.ndf.edit.other", { scope: scopeName(t, row.scope) })}</p>}
      {latest === undefined || draft !== undefined ? null : <PullChange row={row} pull={latest} base={base} machineId={place.machineId} onAgain={put} />}
      {draft === undefined ? null : (
        <div role="status" data-part="ndf-draft">
          <p>{draft.value === null ? t("settings.ndf.repo.draftRemove") : t("settings.ndf.repo.draftSet", { value: valueText(t, { value: draft.value }, row.unit) })}</p>
          <Button onClick={() => put(draft.expected, draft.expected)}>{t("settings.ndf.repo.undo")}</Button>
        </div>
      )}
      <ActionNotes action={pulls.action} online={editing.io.online()} />
      <ValueForm
        key={current}
        rule={rule}
        unit={row.unit}
        current={current}
        busy={pulls.action.busy}
        online
        saveKey="settings.ndf.repo.add"
        refuses={(value) => ndfSettingRefusal(row.definition, "repo", value) !== null}
        onSave={(value) => put(value, expected)}
        create={{ online: editing.io.online(), onCreate: (value) => pulls.create(withDraft(drafts, row.key, value, expected)) }}
        onRemove={() => put(null, expected)}
        removeNote={removeNoteOf(t, row, "repo", base !== (valueOfScope(row, "repo")?.value ?? null))}
      />
      <AskDialog action={pulls.action} />
    </section>
  );
}

/** ためたリポジトリの変更を、まとめて 1 つの Pull Request にする。作れたら、ためた変更を空にする */
function usePullCreate(editing: Editing) {
  const { client, io, place: { machineId, container, repository }, setDrafts, reload } = editing;
  const action = useSettingsAction(client, io, { returnTo: routePath("R23"), failed: "screens.me.failed", reload });
  const create = (drafts: Drafts) => {
    if (repository === null) return;
    const changes = Object.entries(drafts).map(([key, { value, expected }]) => ({ key, value, expected }));
    action.run("ndf_setting_pulls.create", { changes }, { ids: { project_id: repository.projectId, machine_id: machineId, place: container } }, "settings.ndf.repo.created", () => setDrafts({}));
  };
  return { action, create };
}

/** ためたリポジトリの変更の数と、まとめて 1 つの Pull Request にするボタン */
export function DraftBar({ editing }: { editing: Editing }) {
  const { t } = useI18n();
  const { io, place: { repository }, drafts } = editing;
  const { action, create } = usePullCreate(editing);
  const online = io.online();
  const count = Object.keys(drafts).length;
  if (repository === null) return null;
  return (
    <section aria-label={t("settings.ndf.repo.bar")} data-part="ndf-drafts" className={count === 0 ? undefined : "nd-ndf-drafts"}>
      <ActionNotes action={action} online={online} />
      {count === 0 ? null : (
        <>
          <strong>{t("settings.ndf.repo.count", { count })}</strong>
          <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={() => create(drafts)}>
            {t("settings.ndf.repo.create")}
          </Button>
        </>
      )}
      <AskDialog action={action} />
    </section>
  );
}

export const PullLink = ({ pull: { number, repository } }: { pull: Pick<Pull, "number" | "repository"> }) =>
  number === null ? null : (
    <a href={`https://github.com/${repository}/pull/${number}`} target="_blank" rel="noopener noreferrer">
      {`#${number}`}
    </a>
  );

/** Pull Request を作れなかった理由。PC の GitHub のログインが要るなら、NDF の認証へ進む一手を添える。machineId が無ければ、認証の一覧を開く */
export function PullProblem({ pull: { problem, text }, machineId }: { pull: Pick<Pull, "problem" | "text">; machineId?: string }) {
  const { t } = useI18n();
  return (
    <>
      {problem === null ? null : <p>{t(PULL_PROBLEMS[problem])}</p>}
      {problem === "github_login_required" ? (
        <p data-part="reason-next" data-next="auth">
          <Link className="nd-link-block" to={authSetupPath(machineId)} target="_blank" rel="noopener noreferrer">
            {t("screens.approvals.detail.openAuth")}
          </Link>
        </p>
      ) : null}
      {text === "" ? null : <p className="nd-note nd-ndf-reason">{text}</p>}
    </>
  );
}

// create があれば、値の横に「Pull Request を作成」を主のボタンとして置き、保存（変更に加える）は次に並べる。removeNote は、削除のボタンの横にいつも書く
type FormProps = { rule: NdfSettingRule; unit: string | null; current: string | null; busy: boolean; online: boolean; saveKey?: MessageKey; refuses: (value: string) => boolean; onSave: (value: string) => void; create?: { readonly online: boolean; readonly onCreate: (value: string) => void }; onRemove: () => void; removeNote: string };
function ValueForm({ rule, unit, current, busy, online, saveKey = "settings.ndf.edit.save", refuses, onSave, create, onRemove, removeNote }: FormProps) {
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
  const submit = (to: (value: string) => void) => {
    const value = jsonOfDraft(rule, draft);
    if (value === null || refuses(value)) setInvalid(true);
    else to(value);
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
        {create === undefined ? null : (
          <Button variant="primary" needsConnection={!create.online} disabled={busy || draft === saved} onClick={() => submit(create.onCreate)}>
            {t("settings.ndf.repo.create")}
          </Button>
        )}
        <Button variant={create === undefined ? "primary" : "normal"} needsConnection={!online} disabled={busy || draft === saved} onClick={() => submit(onSave)}>
          {t(saveKey)}
        </Button>
        {current === null ? null : (
          <Button needsConnection={!online} disabled={busy} onClick={onRemove}>
            {t("settings.ndf.edit.remove")}
          </Button>
        )}
      </p>
      {current === null ? null : (
        <p className="nd-note" data-part="ndf-remove-note">
          {removeNote}
        </p>
      )}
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
                  {pull.dockerfile === undefined ? null : <li>{t(pull.dockerfile === "write" ? "settings.ndf.pulls.dockerfile" : "settings.ndf.pulls.dockerfileRemove", { path: SESSION_DOCKERFILE_PATH })}</li>}
                  {pull.prepare === true ? <li>{t("settings.ndf.pulls.prepare")}</li> : null}
                </ul>
                <PullProblem pull={pull} machineId={machineId} />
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

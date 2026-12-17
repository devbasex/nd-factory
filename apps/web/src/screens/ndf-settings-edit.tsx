import type { NdfSettingRule, NdfWritableScope } from "@nd-factory/contracts/rows/local";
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
import { type Blocked, blockedOf, type Change, changesAt, type Changes, type ChangeStatus, choicesOf, currentOf, draftOf, isWritableScope, jsonOfDraft, latestChange, rangeText, type Scope, type SettingRow, statusOf, valueOfScope, valueText } from "./ndf-settings-view.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// ndf設定の変更（#752。detail/ndf-settings.md の「変更の画面」）。1 つのキーを、ユーザー・所有PC・コンテナのスコープで追加・変更・削除する。
// 入力欄は NDF の定義の形から作り、変えられるかと値の形は、API・nd ランタイムと同じ規則（core の ndf-setting.ts）で見る

const STATUS: Readonly<Record<ChangeStatus, { tone: Tone; key: MessageKey }>> = {
  waiting: { tone: "pending", key: "settings.ndf.changes.status.waiting" },
  done: { tone: "done", key: "settings.ndf.changes.status.done" },
  conflict: { tone: "failed", key: "settings.ndf.changes.status.conflict" },
  failed: { tone: "failed", key: "settings.ndf.changes.status.failed" },
  withdrawn: { tone: "neutral", key: "settings.ndf.changes.status.withdrawn" },
  expired: { tone: "stopped", key: "settings.ndf.changes.status.expired" },
};
export const BLOCKED_KEYS: Readonly<Record<Blocked, MessageKey>> = {
  later: "settings.ndf.edit.blocked.later",
  unknown: "settings.ndf.edit.blocked.unknown",
  notAllowed: "settings.ndf.edit.blocked.notAllowed",
  noContainer: "settings.ndf.edit.blocked.noContainer",
  managed: "settings.ndf.edit.blocked.managed",
  pending: "settings.ndf.edit.blocked.pending",
  runtime: "settings.ndf.edit.blocked.runtime",
  runtimeContainer: "settings.ndf.edit.blocked.runtimeContainer",
  class: "settings.ndf.edit.blocked.class",
  form: "settings.ndf.edit.blocked.form",
};
// そのスコープの値が、どこまで効くか
const REACH_KEYS: Readonly<Record<NdfWritableScope, MessageKey>> = {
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
  readonly machineId: string;
  // 見る場所（コンテナの ID か「PC だけ」）
  readonly container: string;
  // サーバーが、この場所の値を最後に受けた時刻
  readonly receivedAt: string;
  // まだ読めていなければ null
  readonly changes: Changes | null;
  readonly reload: () => void;
};

/** ユーザーの設定の正本と、最近の変更。反映を待つ変更がある間は、`reloadValues` と一緒に短い間隔で読み直す */
export function useChanges(client: RouteClient<"R23">, io: ScreenIo, machineId: string, container: string, receivedAt: string | null, live: boolean, reloadValues: () => void): { changes: Changes | null; reload: () => void } {
  const spec = useMemo(
    (): ReadSpec<"R23", Changes | null> => ({
      reads: [{ op: "ndf_setting_changes.get", item: { machine_id: machineId } }],
      offline: "unreadable",
      returnTo: routePath("R23"),
      select: (parts) => {
        const all = (parts["ndf_setting_changes.get"] ?? null) as Changes | null;
        return all === null ? null : changesAt(all, container);
      },
    }),
    [machineId, container],
  );
  const read = useScreenRead(spec, client, io);
  const { reload } = read;
  const changes = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const waiting = live && io.online() && receivedAt !== null && changes?.changes.some((c) => statusOf(c, receivedAt) === "waiting" && io.clock.epochMs() - Date.parse(c.created_at) < WAIT_MAX_MS) === true;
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

/** 選んだスコープの値の欄。変えられなければ、理由を出す */
export function ScopeEditor({ row, scope, editing }: { row: SettingRow; scope: Scope; editing: Editing }) {
  const { t } = useI18n();
  const blocked = blockedOf(row, scope, editing.container, editing.changes?.container_writable);
  const rule = row.definition?.rule;
  if (blocked !== null || rule === undefined || !isWritableScope(scope)) {
    return (
      <div data-part="ndf-blocked" data-blocked={blocked ?? "form"}>
        <p className="nd-note">{t(BLOCKED_KEYS[blocked ?? "form"], { scope: scopeName(t, scope), word: scope })}</p>
        {blocked === "managed" ? <Link to={`${routePath("R19")}?machine=${editing.machineId}&item=limits`}>{t("settings.ndf.edit.concurrency")}</Link> : null}
      </div>
    );
  }
  if (editing.changes === null) return editing.io.online() ? <p className="nd-note">{t("settings.ndf.edit.unavailable")}</p> : <p className="nd-note">{t("common.needsConnection")}</p>;
  return <Editor row={row} scope={scope} rule={rule} editing={editing} changes={editing.changes} />;
}

function Editor({ row, scope, rule, editing, changes }: { row: SettingRow; scope: NdfWritableScope; rule: NdfSettingRule; editing: Editing; changes: Changes }) {
  const { t } = useI18n();
  const { client, io, machineId, container, receivedAt, reload } = editing;
  const action = useSettingsAction(client, io, { returnTo: routePath("R23"), failed: "screens.me.failed", reload });
  const [removing, setRemoving] = useState(false);
  const online = io.online();
  const current = currentOf(row, scope, changes, receivedAt);
  const latest = latestChange(changes, scope, row.key);
  const status = latest === undefined ? null : statusOf(latest, receivedAt);
  const show = (value: string): string => valueText(t, { value }, row.unit);
  const send = (value: string | null, expected: string | null) =>
    action.run("ndf_setting_changes.create", { value }, { ids: { machine_id: machineId, ...(scope === "container" ? { place: container } : {}), scope, key: row.key }, check: { expected } }, value === null ? "settings.ndf.edit.removed" : "settings.ndf.edit.saved");
  const next = row.after_removal?.find((a) => a.removed === scope);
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
      <ConfirmDialog
        open={removing}
        danger
        title={t("settings.ndf.edit.removeTitle", { scope: scopeName(t, scope) })}
        body={next === undefined || status === "waiting" ? t("settings.ndf.edit.removeUnknown", { key: row.key }) : t("settings.ndf.edit.removeNext", { key: row.key, scope: scopeName(t, next.scope), value: valueText(t, next, row.unit) })}
        confirmLabel={t("settings.ndf.edit.remove")}
        onConfirm={() => {
          setRemoving(false);
          send(null, current);
        }}
        onClose={() => setRemoving(false)}
      />
      <AskDialog action={action} />
    </section>
  );
}

type FormProps = { rule: NdfSettingRule; unit: string | null; current: string | null; busy: boolean; online: boolean; refuses: (value: string) => boolean; onSave: (value: string) => void; onRemove: () => void };
function ValueForm({ rule, unit, current, busy, online, refuses, onSave, onRemove }: FormProps) {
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
          {t("settings.ndf.edit.save")}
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
export function RecentChanges({ changes, receivedAt, rows }: { changes: Changes; receivedAt: string; rows: readonly SettingRow[] }) {
  const { t } = useI18n();
  const unitOf = new Map(rows.map((row) => [row.key, row.unit]));
  return (
    <section aria-label={t("settings.ndf.changes.title")} data-part="ndf-changes">
      <h2>{t("settings.ndf.changes.title")}</h2>
      <p className="nd-note">{t("settings.ndf.changes.lead")}</p>
      {changes.changes.length === 0 ? <p>{t("settings.ndf.changes.none")}</p> : null}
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
    </section>
  );
}

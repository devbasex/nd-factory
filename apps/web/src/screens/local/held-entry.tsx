import type { AccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import type { HeldEntryChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { useContext, useState } from "react";
import { Link } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatNumber } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { DELIVERY_KEYS, KIND_KEYS } from "../secret-parts.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { existingOf, GroupsUnread, placeLabel, ProjectsNote, useCardRead } from "./secret-entry.tsx";
import { SessionFeedContext } from "./session-feed.ts";

// 預けた値を使うシークレットの登録のカード（issues/3877/design.md の「値を出さずに登録の案へ渡す」）。値は PC の中にあり、フロントには届かない。
// 本人は、名前・登録先・渡し方・大きさを読んで確定する。確定した後に PC が値を送るので、PC がつながっていない間は確定させない

type Plan = ListRow<"setting_plans.list">;
type PlanChange = Plan["changes"][number];
type Progress = NonNullable<PlanChange["registration"]>;
type HeldEntry = Pick<PlanChange, "state" | "registration"> & { readonly index: number; readonly change: HeldEntryChange };

/** 案のうち、預けた値を使う登録 */
const heldEntriesOf = (plan: Plan): HeldEntry[] =>
  plan.changes.flatMap(({ change, state, registration }, index) => {
    if (change.kind !== "secret_entry" || change.held === undefined || change.held_bytes === undefined) return [];
    return [{ index, state, registration, change: { ...change, held: change.held, held_bytes: change.held_bytes } }];
  });
export const hasHeldEntry = (plan: Plan): boolean => heldEntriesOf(plan).length > 0;
export const hasOpenHeldEntry = (plan: Plan): boolean => heldEntriesOf(plan).some(({ state }) => state === "open");
/** PC が値を送るのを待っている登録の期限（ミリ秒）。過ぎたら読み直す */
export const heldDuesOf = (plan: Plan): number[] => heldEntriesOf(plan).flatMap(({ registration }) => (registration?.state === "waiting" ? [Date.parse(registration.deliver_by)] : []));

/** 登録できなかった理由と、次にすること */
const PROBLEM_KEYS: Readonly<Record<NonNullable<Progress["reason"]>, MessageKey>> = {
  held_value_missing: "errors.reason.held_value_missing",
  name_not_allowed: "errors.reason.name_not_allowed",
  cloud_key_not_allowed: "errors.reason.cloud_key_not_allowed",
  value_too_long: "errors.reason.value_too_long",
  name_taken: "local.heldEntry.problems.name_taken",
  not_found: "local.heldEntry.problems.not_found",
  unreadable: "local.heldEntry.problems.unreadable",
  not_copyable: "local.heldEntry.problems.unreadable",
  conflict: "local.heldEntry.problems.conflict",
};

type Props = { client: RouteClient<"R17">; io: ScreenIo; frame: FrameState; plan: Plan; returnTo: string };

/** 1 つの案の、預けた値を使う登録。1 件ずつ確定する */
export function HeldEntries({ plan, ...shown }: Props) {
  return heldEntriesOf(plan).map((entry) => <HeldEntryCard key={entry.index} plan={plan} entry={entry} {...shown} />);
}

/** 値のある PC が、今つながっているか。一覧を読み終えるまでは分からない */
function useConnection(machineId: string | undefined): "online" | "offline" | "unknown" {
  const { kind, machines } = useContext(SessionFeedContext);
  if (kind !== "ready") return "unknown";
  return machines.find(({ machine_id }) => machine_id === machineId)?.state === "online" ? "online" : "offline";
}

function HeldEntryCard({ client, io, frame, plan, entry, returnTo }: Props & { entry: HeldEntry }) {
  const i18n = useI18n();
  const { t, locale } = i18n;
  const { change, index, state, registration } = entry;
  const { place, name } = change;
  const [chosen, setChosen] = useState<AccountGroupRef | null>(null);
  const { read, registered, groups, group, isGroupChosen, isGroupsUnread } = useCardRead({ client, io, returnTo }, place, chosen);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.secrets.failed", reload: read.reload });
  const connection = useConnection(plan.machine_id);
  const online = io.online();
  const title = t("local.settingPlans.changes.secret_entry_held", { name });
  const existing = existingOf(registered.secrets, name, registered.groups, group ?? null, true);
  // 同じ名前の登録済みの値を黙って置き換えないよう、登録先を読み終えるまで確定させない
  const isReady = connection === "online" && (read.kind === "rows" || read.kind === "empty") && !isGroupsUnread && isGroupChosen;
  const confirm = () =>
    action.run("setting_plans.apply", { index, change: { ...change, replace: existing !== undefined, ...(group === undefined ? {} : { account_group: group }) } }, { ids: { plan_id: plan.plan_id } }, "local.heldEntry.confirmed");
  return (
    <section className="nd-secret-entry" data-part="held-entry" data-entry={index} data-state={state} aria-label={title}>
      <h2>{title}</h2>
      <p className="nd-note">{t("local.heldEntry.prepared")}</p>
      <ul>
        <li>{t("local.heldEntry.place", { place: placeLabel(i18n, frame, place) })}</li>
        <li>{t("local.heldEntry.kind", { kind: t(KIND_KEYS[change.secret_kind]) })}</li>
        <li>{t("local.heldEntry.delivery", { delivery: t(DELIVERY_KEYS[change.delivery]) })}</li>
        <li>{t("local.heldEntry.size", { bytes: formatNumber(change.held_bytes, locale) })}</li>
      </ul>
      <ProjectsNote frame={frame} place={place} />
      {change.description === undefined ? null : <p className="nd-note">{t("local.secretEntry.purpose", { text: change.description })}</p>}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {state === "open" ? <ProgressNote registration={registration} /> : <StatusBadge tone="done" labelKey="screens.secrets.tools.entryDone" />}
      {state !== "open" || registration?.state === "waiting" ? null : (
        <>
          {existing === undefined ? null : <p className="nd-note">{t("local.secretEntry.taken", { name })}</p>}
          {groups.length === 0 ? null : (
            <SelectField
              label={t("screens.accountGroups.select")}
              value={group ?? ""}
              disabled={action.busy}
              options={[{ value: "", label: t("screens.accountGroups.choose"), disabled: true }, ...groups.map((one) => ({ value: one.account_group, label: one.name }))]}
              onChange={(next) => setChosen(next as AccountGroupRef)}
            />
          )}
          {isGroupsUnread && online ? <GroupsUnread read={read} /> : null}
          <ConnectionNote connection={connection} />
          <div className="nd-pane-actions">
            <Button variant="primary" needsConnection={!online} disabled={action.busy || !isReady} onClick={confirm}>
              {t("local.heldEntry.confirm")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** 確定を押せない理由。つながっていれば出さない */
function ConnectionNote({ connection }: { connection: ReturnType<typeof useConnection> }) {
  const { t } = useI18n();
  if (connection === "online") return null;
  if (connection === "unknown") return <p className="nd-note">{t("local.heldEntry.checkingPc")}</p>;
  return (
    <p role="status" data-part="pc-offline">
      {t("local.heldEntry.pcOffline")} <Link to={routePath("R19")}>{t("local.heldEntry.openPcs")}</Link>
    </p>
  );
}

/** 確定した後の進み。届かなかったか登録できなかったら、理由と次にすること */
function ProgressNote({ registration }: Pick<HeldEntry, "registration">) {
  const { t } = useI18n();
  if (registration === undefined) return null;
  if (registration.state === "waiting") return <StatusBadge tone="running" labelKey="local.heldEntry.waiting" />;
  return (
    <p role="alert" data-part="held-problem">
      {t(registration.reason === null ? "local.heldEntry.expired" : PROBLEM_KEYS[registration.reason])}
    </p>
  );
}

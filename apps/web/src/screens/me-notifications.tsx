import { NOTICE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { DESTINATION_NAME_MAX, digestHoursOf } from "@nd-factory/contracts/rows/notices";
import { use, useEffect, useId, useMemo, useState } from "react";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { type I18n, useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { automaticName, destinationName } from "./shared/destination-name.ts";
import { canPush, currentSubscription, destinationDeviceHere, destinationEnvironmentHere, fingerprintHere } from "./shared/push-subscription.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog, ReadList } from "./shared/settings-parts.tsx";
import { untilCleanup } from "./shared/until-cleanup.ts";

// R14 の通知先（docs/nd-factory/detail/decisions.md の「通知先」）。この端末の Web Push と Slack の Incoming Webhook を足す・試す・外し、名前を変え、詳しい内容を出すかと、まとめて受け取るかを選ぶ。
// 詳しい内容の切り替えと削除は戻せるので、確認を出さずにすぐ行い、だれに読まれうるかと削除の影響を、押す前に読める所へいつも書く（fewer-actions.md の「確認の一覧」16・17）

type Target = ListRow<"notification_targets.list">;

const STATES: Record<Target["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  active: { tone: "running", key: "screens.me.targets.states.active" },
  invalid: { tone: "stopped", key: "screens.me.targets.states.invalid" },
  failed: { tone: "stopped", key: "screens.me.targets.states.failed" },
};

const CREATE = "notification_targets.create";
const UPDATE = "notification_targets.update";

/** まとめて受け取るかと、その時刻の文 */
export const digestText = (t: I18n["t"], { digest, digest_hours }: Pick<Target, "digest" | "digest_hours">): string =>
  digest ? t("screens.me.targets.digestOn", { hours: digest_hours.map((hour) => t("screens.me.targets.hour", { hour: String(hour) })).join("・") }) : t("screens.me.targets.digestOff");

/** 入力した時刻（9, 13, 17 の形）を、早い順で重なりの無い 0〜23 時にする。読めなければ null */
function parseHours(text: string): number[] | null {
  const parts = text.split(/[,、\s]+/).filter((part) => part !== "");
  if (parts.length === 0 || parts.some((part) => !/^\d{1,2}$/.test(part) || Number(part) > 23)) return null;
  return digestHoursOf(parts.map(Number));
}

const base64url = (bytes: ArrayBuffer | null): string => btoa(String.fromCharCode(...new Uint8Array(bytes ?? new ArrayBuffer(0)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

// この端末の購読を、通知先を足す操作の値にする。許可はボタンを押したときだけ求め、断られたら null
async function subscribe(publicKey: string) {
  if ((await Notification.requestPermission()) !== "granted") return null;
  const { pushManager } = await navigator.serviceWorker.ready;
  // 前の購読は、古い公開鍵のものか、サーバーが外したものかもしれない
  await (await pushManager.getSubscription())?.unsubscribe();
  const made = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  return { kind: "web_push", endpoint: made.endpoint, p256dh: base64url(made.getKey("p256dh")), auth: base64url(made.getKey("auth")), device: destinationDeviceHere(), environment: destinationEnvironmentHere() };
}

// onCount は、読めた通知先の数を設定の項目の行へ返す。読めていなければ null
type Props = { client: RouteClient<"R14">; io: ScreenIo; publicKey: string | undefined; onCount?: (count: number | null) => void };

/** 通知先を足すダイアログの状態と操作。adding は、開いているダイアログの種類 */
function useAdding(action: SettingsAction, publicKey: string | undefined) {
  const [adding, setAdding] = useState<Target["kind"] | null>(null);
  const [url, setUrl] = useState("");
  const [details, setDetails] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const close = () => {
    setAdding(null);
    setUrl("");
    setDetails(false);
    setErrors({});
  };
  const addDevice = async () => {
    close();
    try {
      const made = publicKey === undefined ? null : await subscribe(publicKey);
      const values = { ...made, show_details: details };
      if (made === null) action.setNote({ key: "screens.me.targets.denied", alert: true });
      else if (!checkFields(CREATE, values).ok) action.setNote({ key: "screens.me.targets.unsupported", alert: true });
      else action.run(CREATE, values, { ids: {} }, "screens.me.targets.added");
    } catch {
      action.setNote({ key: "screens.me.targets.subscribeFailed", alert: true });
    }
  };
  const addSlack = () => {
    const values = { kind: "slack", webhook_url: url.trim(), show_details: details };
    const invalid = fieldErrorsOf(checkFields(CREATE, values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    close();
    action.run(CREATE, values, { ids: {} }, "screens.me.targets.added");
  };
  return { adding, setAdding, url, setUrl, details, setDetails, errors, close, addDevice, addSlack };
}

function AddDialogs({ of }: { of: ReturnType<typeof useAdding> }) {
  const { t } = useI18n();
  const riskId = useId();
  const { adding, url, setUrl, details, setDetails, errors, close, addDevice, addSlack } = of;
  // 危険を読んでから選べるよう、説明を先に置く
  const detailsChoice = (
    <>
      <p id={riskId}>{t("screens.me.targets.detailsRisk")}</p>
      <label>
        <input type="checkbox" checked={details} onChange={(event) => setDetails(event.target.checked)} aria-describedby={riskId} />
        <span>{t("screens.me.targets.showDetails")}</span>
      </label>
    </>
  );

  return (
    <>
      <FormDialog
        open={adding === "web_push"}
        title={t("screens.me.targets.addDevice")}
        body={t("screens.me.targets.addDeviceBody")}
        confirmLabel={t("screens.me.targets.add")}
        onConfirm={() => void addDevice()}
        onClose={close}
      >
        {detailsChoice}
      </FormDialog>
      <FormDialog
        open={adding === "slack"}
        title={t("screens.me.targets.addSlack")}
        body={t("screens.me.targets.addSlackBody")}
        confirmLabel={t("screens.me.targets.add")}
        onConfirm={addSlack}
        onClose={close}
      >
        <TextField label={t("fields.notification_targets_create.webhook_url.label")} value={url} onChange={setUrl} errorKey={errors["webhook_url"]} />
        {detailsChoice}
      </FormDialog>
    </>
  );
}

/** まとめて受け取るかの切り替えと、時刻を入れるダイアログの状態。batching は時刻を入れている通知先 */
function useBatching(action: SettingsAction) {
  const [batching, setBatching] = useState<Target | null>(null);
  const [hours, setHours] = useState("");
  const [hoursError, setHoursError] = useState<MessageKey | undefined>(undefined);
  const openBatching = (target: Target) => {
    setHours(target.digest_hours.join(", "));
    setHoursError(undefined);
    setBatching(target);
  };
  const setBatched = ({ destination_id }: Target, digest: boolean) => {
    const digest_hours = digest ? parseHours(hours) : null;
    if (digest && digest_hours === null) {
      setHoursError("screens.me.targets.digestHoursInvalid");
      return;
    }
    setBatching(null);
    action.run(UPDATE, digest_hours === null ? { digest } : { digest, digest_hours }, { ids: { destination_id } }, digest ? "screens.me.targets.digestShown" : "screens.me.targets.digestHidden");
  };
  return { batching, hours, setHours, hoursError, openBatching, setBatched, close: () => setBatching(null) };
}

function BatchingDialog({ of }: { of: ReturnType<typeof useBatching> }) {
  const { t } = useI18n();
  const { batching, hours, setHours, hoursError, setBatched, close } = of;
  return (
    <FormDialog
      open={batching !== null}
      title={t("screens.me.targets.digestTitle")}
      body={t("screens.me.targets.digestBody")}
      confirmLabel={t("screens.me.targets.digest")}
      onConfirm={() => batching !== null && setBatched(batching, true)}
      onClose={close}
    >
      <TextField label={t("screens.me.targets.digestHours")} value={hours} onChange={setHours} errorKey={hoursError} />
    </FormDialog>
  );
}

/** 名前を変えるダイアログ。空にすると、付けた名前を消して自動の名前に戻す */
function RenameDialog({ target, onSave, onClose }: { target: Target; onSave: (name: string | null) => void; onClose: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const saved = target.name ?? "";
  const [name, setName] = useState(saved);
  const trimmed = name.trim();
  const isSame = trimmed === saved;
  const save = () => {
    if (!isSame) onSave(trimmed === "" ? null : trimmed);
  };
  return (
    <FormDialog
      open
      title={t("screens.me.targets.rename")}
      body={t("screens.me.targets.renameHint", { name: automaticName(i18n, target) })}
      confirmLabel={t("screens.me.targets.renameSave")}
      confirmDisabled={isSame}
      onConfirm={save}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <TextField label={t("screens.me.targets.name")} value={name} onChange={setName} saved={saved} maxLength={DESTINATION_NAME_MAX} />
      </form>
    </FormDialog>
  );
}

type TargetRowProps = {
  target: Target;
  // この端末の購読か
  isHere: boolean;
  // この種類の通知を、この環境で止めているか
  isStopped: boolean;
  online: boolean;
  busy: boolean;
  // 切り替えと削除の説明の要素の ID
  detailsNoteId: string;
  removeNoteId: string;
  onShown: (show: boolean) => void;
  onDigest: () => void;
  onTest: () => void;
  onRename: () => void;
  onRemove: () => void;
};

function TargetRow({ target, isHere, isStopped, online, busy, detailsNoteId, removeNoteId, onShown, onDigest, onTest, onRename, onRemove }: TargetRowProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const name = destinationName(i18n, target);
  return (
    <li data-target={target.destination_id}>
      <span>
        {name} <code className="nd-note">…{target.last4}</code>
      </span>
      {isStopped ? <StatusBadge tone="stopped" labelKey="screens.me.targets.stoppedHere" /> : null}
      {isStopped && target.state === "active" ? null : <StatusBadge tone={STATES[target.state].tone} labelKey={STATES[target.state].key} />}
      {isHere ? <span className="nd-note">{t("screens.me.targets.here")}</span> : null}
      {target.state === "active" ? null : <span className="nd-note">{t(target.kind === "slack" ? "screens.me.targets.fixSlack" : "screens.me.targets.fixPush")}</span>}
      <span className="nd-note">{t(target.show_details ? "screens.me.targets.withDetails" : "screens.me.targets.withoutDetails")}</span>
      <Button needsConnection={!online} disabled={busy} onClick={() => onShown(!target.show_details)} aria-describedby={detailsNoteId}>
        {t(target.show_details ? "screens.me.targets.hideDetails" : "screens.me.targets.showDetails")}
      </Button>
      <span className="nd-note">{digestText(t, target)}</span>
      <Button needsConnection={!online} disabled={busy} onClick={onDigest}>
        {t(target.digest ? "screens.me.targets.noDigest" : "screens.me.targets.digest")}
      </Button>
      <Button needsConnection={!online} disabled={busy || isStopped} onClick={onTest}>
        {t("screens.me.targets.test")}
      </Button>
      <Button needsConnection={!online} disabled={busy} aria-label={t("screens.me.targets.renameOf", { name: `${name} …${target.last4}` })} onClick={onRename}>
        {t("screens.me.targets.rename")}
      </Button>
      <Button needsConnection={!online} disabled={busy} onClick={onRemove} aria-describedby={removeNoteId}>
        {t("screens.me.targets.remove")}
      </Button>
    </li>
  );
}

/** このブラウザーで通知を受け取っていないことと、次にすることの文言。どの行が古い通知先かは見分けられないので、端末の通知先が残っていれば、削除して追加し直せることも伝える */
function notReceivingKey(targets: Target[]): MessageKey {
  if (Notification.permission === "denied") return "screens.me.targets.notHereDenied";
  return targets.some(({ kind }) => kind === "web_push") ? "screens.me.targets.notHereOld" : "screens.me.targets.notHere";
}

export function NotificationTargets({ client, io, publicKey, onCount }: Props) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", Target[]> => ({
      reads: [{ op: "notification_targets.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo: "/me",
      select: (parts) => rowsOf<Target>(parts["notification_targets.list"]),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo: "/me", failed: "screens.me.failed", reload: read.reload });
  const online = io.online();
  // この種類の通知を、この環境で止めているか。まだ読めていない間は、止めていると言わない
  const flags = use(FeatureFlagsContext);
  const detailsNoteId = useId();
  const removeNoteId = useId();
  // この端末の購読の要約値。undefined はまだ調べていない、null は購読が無い
  const [here, setHere] = useState<string | null | undefined>(undefined);
  const adding = useAdding(action, publicKey);
  const batching = useBatching(action);
  const [renaming, setRenaming] = useState<Target | null>(null);
  const targets = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const count = targets === null ? null : targets.length;
  useEffect(() => onCount?.(count), [count, onCount]);
  useEffect(() => untilCleanup(fingerprintHere(), setHere), [targets]);

  // 受け取れないブラウザー（noPush）と、端末を足せない設置では、次にすることが違うので出さない
  const isNotReceivingHere = publicKey !== undefined && canPush() && targets !== null && here !== undefined && !targets.some(({ fingerprint }) => fingerprint === here);

  const setShown = ({ destination_id }: Target, show_details: boolean) => {
    action.run(UPDATE, { show_details }, { ids: { destination_id } }, show_details ? "screens.me.targets.detailsShown" : "screens.me.targets.detailsHidden");
  };
  const test = (target: Target) =>
    action.run("notification_targets.test", undefined, { ids: { destination_id: target.destination_id } }, "screens.me.targets.tested", (item) => {
      if (item["sent"] === false) action.setNote({ key: "screens.me.targets.testFailed", alert: true });
      else if (item["sent"] === null) action.setNote({ key: "screens.me.targets.testUnknown", alert: false });
    });
  const rename = ({ destination_id }: Target, name: string | null) => {
    setRenaming(null);
    action.run(UPDATE, { name }, { ids: { destination_id } }, "screens.me.targets.renamed");
  };
  const remove = ({ destination_id, fingerprint }: Target) => {
    action.run("notification_targets.delete", undefined, { ids: { destination_id } }, "screens.me.targets.removed", () => {
      if (fingerprint === here) void currentSubscription().then((s) => s?.unsubscribe());
    });
  };

  return (
    <section data-part="notification-targets">
      <h2>{t("screens.me.targets.title")}</h2>
      <p className="nd-note">{t("screens.me.targets.help")}</p>
      <ActionNotes action={action} online={online} />
      {isNotReceivingHere ? (
        <p role="status" data-part="not-receiving-here">
          {t(notReceivingKey(targets))}
        </p>
      ) : null}
      <p>
        {publicKey === undefined || !canPush() ? null : (
          <Button needsConnection={!online} disabled={action.busy || targets === null} onClick={() => adding.setAdding("web_push")}>
            {t("screens.me.targets.addDevice")}
          </Button>
        )}
        <Button needsConnection={!online} disabled={action.busy || targets === null} onClick={() => adding.setAdding("slack")}>
          {t("screens.me.targets.addSlack")}
        </Button>
      </p>
      {publicKey !== undefined && !canPush() ? <p className="nd-note">{t("screens.me.targets.noPush")}</p> : null}
      <ReadList read={read} emptyKey="screens.me.targets.empty">
        {(targets) => (
          <>
            <p className="nd-note" id={detailsNoteId} data-part="details-note">
              {t("screens.me.targets.detailsNote")}
            </p>
            <p className="nd-note" id={removeNoteId} data-part="remove-note">
              {t("screens.me.targets.removeNote")}
            </p>
            <ul className="nd-queue">
              {targets.map((target) => (
                <TargetRow
                  key={target.destination_id}
                  target={target}
                  isHere={target.fingerprint === here}
                  isStopped={flags.get(NOTICE_FLAGS[target.kind]) === false}
                  online={online}
                  busy={action.busy}
                  detailsNoteId={detailsNoteId}
                  removeNoteId={removeNoteId}
                  onShown={(show) => setShown(target, show)}
                  onDigest={() => (target.digest ? batching.setBatched(target, false) : batching.openBatching(target))}
                  onTest={() => test(target)}
                  onRename={() => setRenaming(target)}
                  onRemove={() => remove(target)}
                />
              ))}
            </ul>
          </>
        )}
      </ReadList>
      <AddDialogs of={adding} />
      <BatchingDialog of={batching} />
      {renaming === null ? null : <RenameDialog target={renaming} onSave={(name) => rename(renaming, name)} onClose={() => setRenaming(null)} />}
      <AskDialog action={action} />
    </section>
  );
}

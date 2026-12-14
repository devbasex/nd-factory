import { useEffect, useId, useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "./shared/settings-parts.tsx";

// R14 の通知先（docs/nd-factory/detail/decisions.md の「通知先」）。この端末の Web Push と Slack の Incoming Webhook を足す・試す・外し、詳しい内容を出すかを選ぶ

type Target = ListRow<"notification_targets.list">;

const KIND_KEYS: Record<Target["kind"], MessageKey> = { web_push: "screens.me.targets.kinds.web_push", slack: "screens.me.targets.kinds.slack" };
const STATES: Record<Target["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  active: { tone: "running", key: "screens.me.targets.states.active" },
  invalid: { tone: "stopped", key: "screens.me.targets.states.invalid" },
  failed: { tone: "stopped", key: "screens.me.targets.states.failed" },
};

const CREATE = "notification_targets.create";
const UPDATE = "notification_targets.update";

// iOS はホーム画面に加えた Web アプリの中でだけ PushManager を持つ
const canPush = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

const currentSubscription = async (): Promise<PushSubscription | null> => (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()) ?? null;

const base64url = (bytes: ArrayBuffer | null): string => btoa(String.fromCharCode(...new Uint8Array(bytes ?? new ArrayBuffer(0)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

// この端末の購読を、通知先を足す操作の値にする。許可はボタンを押したときだけ求め、断られたら null
async function subscribe(publicKey: string) {
  if ((await Notification.requestPermission()) !== "granted") return null;
  const { pushManager } = await navigator.serviceWorker.ready;
  // 前の購読は、古い公開鍵のものか、サーバーが外したものかもしれない
  await (await pushManager.getSubscription())?.unsubscribe();
  const made = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  return { kind: "web_push", endpoint: made.endpoint, p256dh: base64url(made.getKey("p256dh")), auth: base64url(made.getKey("auth")) };
}

// 一覧の行と比べる、この端末の購読の要約値。購読が無ければ null
async function fingerprintHere(): Promise<string | null> {
  const subscription = canPush() ? await currentSubscription() : null;
  if (subscription === null) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(subscription.endpoint));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// onCount は、読めた通知先の数を設定の項目の行へ返す。読めていなければ null
type Props = { client: RouteClient<"R14">; io: ScreenIo; publicKey: string | undefined; onCount?: (count: number | null) => void };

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
  const riskId = useId();
  const [here, setHere] = useState<string | null>(null);
  const [adding, setAdding] = useState<"web_push" | "slack" | null>(null);
  const [url, setUrl] = useState("");
  const [details, setDetails] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [removing, setRemoving] = useState<Target | null>(null);
  // 詳しい内容を出すかを確かめている通知先
  const [revealing, setRevealing] = useState<Target | null>(null);
  const targets = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const count = targets === null ? null : targets.length;
  useEffect(() => onCount?.(count), [count, onCount]);
  useEffect(() => {
    let alive = true;
    void fingerprintHere().then(
      (found) => alive && setHere(found),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [targets]);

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
  const setShown = ({ destination_id }: Target, show_details: boolean) => {
    setRevealing(null);
    action.run(UPDATE, { show_details }, { ids: { destination_id } }, show_details ? "screens.me.targets.detailsShown" : "screens.me.targets.detailsHidden");
  };
  const test = (target: Target) =>
    action.run("notification_targets.test", undefined, { ids: { destination_id: target.destination_id } }, "screens.me.targets.tested", (item) => {
      if (item["sent"] === false) action.setNote({ key: "screens.me.targets.testFailed", alert: true });
      else if (item["sent"] === null) action.setNote({ key: "screens.me.targets.testUnknown", alert: false });
    });
  const remove = () => {
    if (removing === null) return;
    const { destination_id, fingerprint } = removing;
    setRemoving(null);
    action.run("notification_targets.delete", undefined, { ids: { destination_id } }, "screens.me.targets.removed", () => {
      if (fingerprint === here) void currentSubscription().then((s) => s?.unsubscribe());
    });
  };

  let list;
  if (read.kind === "loading") list = <p className="nd-note">{t("common.loading")}</p>;
  else if (read.kind === "offline") list = <p className="nd-note">{t("state.offlineNotCached")}</p>;
  else if (targets === null) {
    list = (
      <div role="alert">
        <p>{t(reasonKey("unavailable"))}</p>
        <Button onClick={read.reload}>{t("common.retry")}</Button>
      </div>
    );
  } else if (targets.length === 0) list = <p className="nd-note">{t("screens.me.targets.empty")}</p>;
  else {
    list = (
      <ul className="nd-queue">
        {targets.map((target) => (
          <li key={target.destination_id} data-target={target.destination_id}>
            <span>
              {t(KIND_KEYS[target.kind])} <code>…{target.last4}</code>
            </span>
            <StatusBadge tone={STATES[target.state].tone} labelKey={STATES[target.state].key} />
            {target.fingerprint === here ? <span className="nd-note">{t("screens.me.targets.here")}</span> : null}
            {target.state === "active" ? null : <span className="nd-note">{t(target.kind === "slack" ? "screens.me.targets.fixSlack" : "screens.me.targets.fixPush")}</span>}
            <span className="nd-note">{t(target.show_details ? "screens.me.targets.withDetails" : "screens.me.targets.withoutDetails")}</span>
            <Button needsConnection={!online} disabled={action.busy} onClick={() => (target.show_details ? setShown(target, false) : setRevealing(target))}>
              {t(target.show_details ? "screens.me.targets.hideDetails" : "screens.me.targets.showDetails")}
            </Button>
            <Button needsConnection={!online} disabled={action.busy} onClick={() => test(target)}>
              {t("screens.me.targets.test")}
            </Button>
            <Button needsConnection={!online} disabled={action.busy} onClick={() => setRemoving(target)}>
              {t("screens.me.targets.remove")}
            </Button>
          </li>
        ))}
      </ul>
    );
  }

  // 危険を読んでから選べるよう、説明を先に置く
  const detailsChoice = (
    <>
      <p id={riskId}>{t("screens.me.targets.detailsRisk")}</p>
      <label className="nd-choice">
        <input type="checkbox" checked={details} onChange={(event) => setDetails(event.target.checked)} aria-describedby={riskId} />
        <span>{t("screens.me.targets.showDetails")}</span>
      </label>
    </>
  );

  return (
    <section data-part="notification-targets">
      <h2>{t("screens.me.targets.title")}</h2>
      <p className="nd-note">{t("screens.me.targets.help")}</p>
      <ActionNotes action={action} online={online} />
      <p>
        {publicKey === undefined || !canPush() ? null : (
          <Button needsConnection={!online} disabled={action.busy || targets === null} onClick={() => setAdding("web_push")}>
            {t("screens.me.targets.addDevice")}
          </Button>
        )}
        <Button needsConnection={!online} disabled={action.busy || targets === null} onClick={() => setAdding("slack")}>
          {t("screens.me.targets.addSlack")}
        </Button>
      </p>
      {publicKey !== undefined && !canPush() ? <p className="nd-note">{t("screens.me.targets.noPush")}</p> : null}
      {list}
      <ConfirmDialog
        open={adding === "web_push"}
        title={t("screens.me.targets.addDevice")}
        body={t("screens.me.targets.addDeviceBody")}
        confirmLabel={t("screens.me.targets.add")}
        onConfirm={() => void addDevice()}
        onClose={close}
      >
        {detailsChoice}
      </ConfirmDialog>
      <ConfirmDialog
        open={adding === "slack"}
        title={t("screens.me.targets.addSlack")}
        body={t("screens.me.targets.addSlackBody")}
        confirmLabel={t("screens.me.targets.add")}
        onConfirm={addSlack}
        onClose={close}
      >
        <TextField label={t("fields.notification_targets_create.webhook_url.label")} value={url} onChange={setUrl} errorKey={errors["webhook_url"]} />
        {detailsChoice}
      </ConfirmDialog>
      <ConfirmDialog
        open={revealing !== null}
        title={t("screens.me.targets.showDetailsTitle")}
        body={t("screens.me.targets.detailsRisk")}
        confirmLabel={t("screens.me.targets.showDetails")}
        onConfirm={() => revealing !== null && setShown(revealing, true)}
        onClose={() => setRevealing(null)}
      />
      <ConfirmDialog
        open={removing !== null}
        title={t("screens.me.targets.removeTitle")}
        body={t("screens.me.targets.removeBody")}
        confirmLabel={t("screens.me.targets.remove")}
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      />
      <BlindDialog action={action} />
    </section>
  );
}

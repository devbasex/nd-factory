import type { ListRow } from "../../app/operations.ts";
import { formatDate } from "../../i18n/format.ts";
import type { I18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// 通知先の一覧に出す名前（docs/nd-factory/detail/decisions.md の「通知先」）

type Target = ListRow<"notification_targets.list">;
type NamedTarget = Pick<Target, "kind" | "device" | "environment" | "name" | "created_at">;

/** 通知先の種類の名前の文言。名前を持たない設定の控えも使う */
export const KIND_KEYS: Record<Target["kind"], MessageKey> = { web_push: "screens.me.targets.kinds.web_push", slack: "screens.me.targets.kinds.slack" };

/** 自動の名前。見分けられない部分は省き、環境の無い行は、端末の種類と登録した日にする */
export function automaticName(i18n: I18n, { kind, device, environment, created_at }: Omit<NamedTarget, "name">): string {
  const { t } = i18n;
  if (kind === "slack") return t(KIND_KEYS.slack);
  const browser = environment?.browser ?? null;
  const os = environment?.os ? t(environment.os === "ios" && device === "tablet" ? "screens.me.targets.os.ipados" : `screens.me.targets.os.${environment.os}`) : null;
  const name = os !== null && browser !== null ? t("screens.me.targets.osBrowser", { os, browser }) : (os ?? browser);
  if (name === null) return t("screens.me.targets.addedOn", { kind: t(device ? `screens.me.targets.devices.${device}` : KIND_KEYS.web_push), date: formatDate(created_at, i18n) });
  return environment?.app === true ? t("screens.me.targets.inApp", { name }) : name;
}

/** 本人が付けた名前。無ければ自動の名前 */
export const destinationName = (i18n: I18n, target: NamedTarget): string => target.name ?? automaticName(i18n, target);

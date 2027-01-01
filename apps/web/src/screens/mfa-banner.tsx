import type { MfaChange } from "@nd-factory/contracts/rows/mfa";
import { useContext, useEffect, useState } from "react";
import { Link } from "react-router";
import { useAskedAgain } from "../app/asked-again.ts";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { ListRow, RouteClient } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatDateTime } from "../i18n/format.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";

// 多要素認証の変更の帯（docs/nd-factory/mfa.md の「知らせと記録」）。ほかのブラウザーで起きた変更を、どのページでも本文の上に、閉じるまで 1 件 1 行で出す。
// 閉じたことはこの端末にだけ残す。乗っ取った人が閉じても、本人のほかの端末の帯は消えない

/** 読み直す間隔 */
const REFRESH_MS = 5 * 60 * 1000;

const DISMISSED_KEY = "nd-mfa-dismissed";
// 覚えておく、閉じた変更の数。1 人の帯に出る数（rows/mfa.ts の MFA_RECENT_CHANGES_MAX）より多くし、同じ端末でアカウントを替えても残す
const DISMISSED_MAX = 50;

type Change = ListRow<"mfa_methods.list">["recent_changes"][number];

const keyOf = ({ at, change }: Change): string => `${at}:${change.kind}`;

function readDismissed(): readonly unknown[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/** ほかのブラウザーで起きた変更。開いたとき・フォーカスが戻ったとき・5 分ごとに読み、読めなければ今の帯を残す */
function useChanges(client: RouteClient<"R14">, isOn: boolean, online: boolean): readonly Change[] {
  const [read, setRead] = useState<readonly Change[]>([]);
  const asked = useAskedAgain(REFRESH_MS);
  useEffect(() => {
    if (!isOn || !online) return;
    let live = true;
    client.call("mfa_methods.list", [{}]).then(
      (reply) => {
        const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
        const row = first?.ok === true ? first.items[0] : undefined;
        if (live && row !== undefined) setRead(row.recent_changes);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [client, isOn, online, asked]);
  return isOn ? read : [];
}

export function MfaBanner({ client, online }: { readonly client: RouteClient<"R14">; readonly online: boolean }) {
  const { t, locale, timeZone } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("mfa") === true;
  const [dismissed, setDismissed] = useState(readDismissed);
  const shown = useChanges(client, isOn, online).filter((change) => !dismissed.includes(keyOf(change)));
  if (shown.length === 0) return null;
  const close = (change: Change) => {
    const next = [...dismissed, keyOf(change)].slice(-DISMISSED_MAX);
    setDismissed(next);
    try {
      window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    } catch {
      // 残せなければ、このページの間だけ閉じる
    }
  };
  const timeOf = (iso: string): string => formatDateTime(iso, { locale, timeZone });
  return (
    <div className="nd-banner nd-storage-banner" role="status" data-part="mfa-banner">
      {shown.map((change) => (
        <div key={keyOf(change)} className="nd-storage-line" data-change={change.change.kind}>
          <span>{t("mfaBanner.line", { at: timeOf(change.at), what: whatOf(change.change, t, timeOf) })}</span>
          <Button onClick={() => close(change)}>{t("common.close")}</Button>
        </div>
      ))}
      <span>
        {t("mfaBanner.unknown")} <Link to={`${routePath("R14")}?item=mfa`}>{t("mfaBanner.open")}</Link>
      </span>
    </div>
  );
}

/** 何が起きたか */
function whatOf(change: MfaChange, t: ReturnType<typeof useI18n>["t"], timeOf: (iso: string) => string): string {
  switch (change.kind) {
    case "method_added":
    case "method_deleted":
      return t(`mfaBanner.${change.kind}`, { kind: t(`mfaBanner.kinds.${change.method.kind}`), name: change.method.name });
    case "codes_locked":
      return change.locked_until === null ? t("mfaBanner.codes_locked") : t("mfaBanner.codes_locked_until", { until: timeOf(change.locked_until) });
    default:
      return t(`mfaBanner.${change.kind}`);
  }
}

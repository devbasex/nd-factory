import { useEffect, useMemo } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { Loading } from "../../ui/loading.tsx";
import { DELIVERY_KEYS, KIND_KEYS, type Secret } from "../secret-parts.tsx";
import { isReadFailed, type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";

// 設定の案のカードの、シークレットを別のプロジェクトへ渡す前に読むもの（docs/nd-factory/mission-setting-plans.md の「シークレットを別のプロジェクトへ渡す案」）。
// 値は API が返さないので、ここにも無い

/** 渡すものと渡し先。どれも、案を書いたときの値。from・to・team は、元と渡し先のプロジェクトと、渡し先のチームの呼び名 */
export type ShareTarget = { readonly secretId: string; readonly projectId: string; readonly toTeamId: string; readonly from: string; readonly to: string; readonly team: string };
type Props = { readonly client: RouteClient<"R17">; readonly io: ScreenIo; readonly returnTo: string; readonly target: ShareTarget; readonly onRead: (isRead: boolean) => void };
type Seat = ListRow<"seats.list">;

/** 渡すものと、渡し先で使える人の全員と、渡るとどうなるか。すべて読めたときだけ onRead(true) を呼び、確定できるようにする */
export function SecretShareNote({ client, io, returnTo, target, onRead }: Props) {
  const { t } = useI18n();
  const { secretId, projectId, toTeamId, from, to, team } = target;
  const spec = useMemo(
    (): ReadSpec<"R17", { secrets: Secret[]; seats: Seat[] }> => ({
      reads: [
        { op: "secrets.list", item: { holder: "project", project_id: projectId }, pages: "all" },
        { op: "seats.list", item: { team_id: toTeamId }, pages: "all" },
      ],
      offline: "unreadable",
      returnTo,
      select: (parts) => ({ secrets: rowsOf<Secret>(parts["secrets.list"]), seats: rowsOf<Seat>(parts["seats.list"]) }),
    }),
    [projectId, toTeamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const value = isReadFailed(read, io.online()) ? null : valueOf(read);
  const secret = value?.secrets.find((one) => one.secret_id === secretId);
  const seats = value?.seats ?? [];
  const isRead = secret !== undefined && seats.length > 0;
  useEffect(() => onRead(isRead), [isRead, onRead]);
  if (read.kind === "loading") return <Loading />;
  if (!isRead) {
    return (
      <div role="alert" data-part="share-unread">
        <p>{t("local.settingPlans.share.unread")}</p>
        <Button needsConnection={!io.online()} disabled={read.reloading} onClick={read.reload}>
          {t("local.settingPlans.share.readAgain")}
        </Button>
      </div>
    );
  }
  return (
    <div data-part="secret-share">
      <p>{t("local.settingPlans.share.what", { name: secret.name, kind: t(KIND_KEYS[secret.kind]), delivery: t(DELIVERY_KEYS[secret.delivery]) })}</p>
      <p>{t("local.settingPlans.share.use", { use: secret.description ?? t("screens.secrets.detail.noUse") })}</p>
      <p>{t("local.settingPlans.share.where", { from, to, team })}</p>
      <p>{t("local.settingPlans.share.people", { count: seats.length })}</p>
      <ul data-part="share-people">
        {seats.map((seat) => (
          <li key={seat.user_id}>
            {t("local.settingPlans.share.person", { name: seat.display_name || seat.account_label || t("screens.team.items.noName", { id: seat.user_id.slice(-6) }), role: t(`settings.team.roles.${seat.role}`) })}
          </li>
        ))}
      </ul>
      <p className="nd-note">{t("local.settingPlans.share.later")}</p>
      <p>{t("local.settingPlans.share.effects")}</p>
      <ul data-part="share-effects">
        <li>{t("local.settingPlans.share.readable")}</li>
        <li>{t("local.settingPlans.share.follows")}</li>
        <li>{t("local.settingPlans.share.kept")}</li>
      </ul>
    </div>
  );
}

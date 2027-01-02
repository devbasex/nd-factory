import { newPrivateRepositoryUrl } from "@nd-factory/contracts/ndf-home";
import { useEffect, useMemo } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { openExternal } from "../../ui/external-link-dialog.tsx";
import { Loading } from "../../ui/loading.tsx";
import { availableRepositories, GithubConnect, installationsSpec } from "../project-new-github.tsx";
import { useScreenRead, valueOf } from "../shared/read.ts";

// 設定の案のカードの、プロジェクトを作るか、リポジトリを足すチームの GitHub App の接続（docs/nd-factory/detail/setting-plans.md の「プロジェクトを作る案と GitHub App の接続」）。
// 要るリポジトリの名前は案から出すだけで、許すものは GithubConnect の欄で本人が選ぶ。案からは選ばない

/** プロジェクトを作るか、リポジトリを足すチームと、要るリポジトリと、そのうち作るプロジェクトのメインのリポジトリ */
export type TeamNeed = { readonly teamId: string; readonly team: string | null; readonly repositories: readonly string[]; readonly primaries: readonly string[] };
/** チームの ID から、許したリポジトリの小文字の名前。読めていないチームは無い */
export type LinkedRepositories = ReadonlyMap<string, ReadonlySet<string>>;

type Props = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  need: TeamNeed;
  // 会話のパス。GitHub からもここへ戻る
  returnTo: string;
  ready: boolean;
  onLinked: (teamId: string, repositories: ReadonlySet<string> | null) => void;
};

const createUrl = (repository: string): string => {
  const slash = repository.indexOf("/");
  return newPrivateRepositoryUrl(repository.slice(slash + 1), repository.slice(0, slash));
};

/** 要るリポジトリがまだ許されていなければ、その名前と接続の欄を出す。そろっていれば何も出さない */
export function PlanGithub({ client, io, need, returnTo, ready, onLinked }: Props) {
  const { t } = useI18n();
  const { teamId } = need;
  // 導入の 4 つの操作は、どちらのルートの表にもある
  const teamClient = client as unknown as RouteClient<"R9">;
  const spec = useMemo(() => installationsSpec(teamId, returnTo), [teamId, returnTo]);
  const read = useScreenRead(spec, teamClient, io);
  const installations = valueOf(read);
  const linked = useMemo(() => (installations === null ? null : new Set(availableRepositories(installations).map((name) => name.toLowerCase()))), [installations]);
  useEffect(() => onLinked(teamId, linked), [teamId, linked, onLinked]);
  if (read.kind === "loading") return <Loading />;
  const missing = need.repositories.filter((name) => linked?.has(name.toLowerCase()) !== true);
  if (missing.length === 0) return null;
  // 読み直しに失敗しても接続の欄は残す。消すと、戻って確かめた候補を失う
  return (
    <div data-part="plan-github">
      {read.kind === "error" ? <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} /> : null}
      <p>{t("local.settingPlans.needsRepositories", { team: need.team ?? t("local.settingPlans.unknown") })}</p>
      <ul>
        {missing.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
      {/* まだ無いのか、GitHub App から見えないだけかは、ここでは分からない。会話の AI が作れなかったときに、本人が GitHub で作る */}
      {need.primaries
        .filter((name) => missing.includes(name))
        .map((name) => (
          <div key={name} data-part="create-repository">
            <p className="nd-note">{t("local.settingPlans.createNote")}</p>
            <Button onClick={() => openExternal(createUrl(name))}>{t("local.settingPlans.createRepository", { repository: name })}</Button>
          </div>
        ))}
      <GithubConnect client={teamClient} io={io} teamId={teamId} returnTo={returnTo} back={returnTo} ready={ready} onLinked={read.reload} />
    </div>
  );
}

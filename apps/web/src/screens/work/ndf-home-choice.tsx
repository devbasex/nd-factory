import { isSameRepository, NDF_HOME_NAME, type NdfHomeFound, ndfHomePlan } from "@nd-factory/contracts/ndf-home";
import { useMemo, useState } from "react";
import { useLocation } from "react-router";
import { waitingHomeReturn } from "../../app/github-flow.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { myWorkPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { GithubConnect } from "../project-new-github.tsx";
import { PrivateRepositoryChoice } from "../shared/private-repository.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { NdfHomeCreate } from "./ndf-home-create.tsx";

// ndf-home にするリポジトリの選び方（docs/nd-factory/detail/work-repository.md の「ndf-home を作る・つなぐ」）。登録と、別のリポジトリへの変更が使う

/** GitHub で作成したリポジトリの名前。GitHub から戻って読み込み直した後も続ける */
export const useCreatedHome = () => useState<string | null>(() => waitingHomeReturn(window.sessionStorage)?.wanted ?? null);

export type HomeChoiceProps = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  // 登録する先の、1 人だけのチーム
  teamId: string;
  // 今の ndf-home。登録の前は null。候補に出さず、一覧でも選べなくする
  current: string | null;
  busy: boolean;
  // 端末のデータを開き終えたか。GitHub からの戻りは、開き終えてから確かめる
  ready: boolean;
  // GitHub で作成したリポジトリの名前。結ぶまで持つ
  created: string | null;
  onCreated: (name: string | null) => void;
  // 今あるものから選んだリポジトリを決めるボタン
  submitLabel: MessageKey;
  onPick: (repository: string) => void;
};

// 作るか、つなぐか、空のものをそのまま使うか（docs/nd-factory/mission-work.md の「専用のリポジトリ」）。1 人だけのチームの導入で読める
// ndf-home の名前のリポジトリを読み、印のあるものは新しく作らずにつなぐ。印の無い、中身のあるものには書き込まず、空いている名前で作る
function HomePlan({ client, io, teamId, returnTo, current, onPick, busy, created, onCreated }: Omit<HomeChoiceProps, "submitLabel" | "ready"> & { returnTo: string }) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", NdfHomeFound[]> => ({
      reads: [{ op: "ndf_homes.list", item: { team_id: teamId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["ndf_homes.list"] ?? []) as ListRow<"ndf_homes.list">[],
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
  const found = valueOf(read) ?? [];
  const plan = ndfHomePlan(found, current);
  if (plan.kind === "create") {
    // 同じ名前があっても印が無ければ、つながず別の名前を出す
    const unmarked = found.find((repository) => repository.github_repo.toLowerCase().endsWith(`/${NDF_HOME_NAME}`) && !isSameRepository(repository.github_repo, current));
    return (
      <div data-part="ndf-home-plan" data-plan="create">
        {unmarked === undefined ? null : <p className="nd-note">{t("screens.work.home.unmarked", { repository: unmarked.github_repo })}</p>}
        <NdfHomeCreate key={plan.name} name={created ?? plan.name} onOpened={onCreated} />
      </div>
    );
  }
  return (
    <div data-part="ndf-home-plan" data-plan={plan.kind}>
      <p>{t(plan.kind === "connect" ? "screens.work.home.connectLead" : "screens.work.home.adoptLead", { repository: plan.github_repo })}</p>
      <p>
        <Button variant="primary" needsConnection={!io.online()} disabled={busy} onClick={() => onPick(plan.github_repo)}>
          {t(plan.kind === "connect" ? "screens.work.home.connect" : "screens.work.home.adopt")}
        </Button>
      </p>
    </div>
  );
}

export function HomeChoice({ submitLabel, ready, ...props }: HomeChoiceProps) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const { client, io, teamId, current, busy, onPick, created, onCreated } = props;
  // 今結んだリポジトリ。選んでおき、作る・つなぐ案は出さない
  const [linked, setLinked] = useState<string | null>(null);
  const onLinked = (added: string[]) => {
    onCreated(null);
    setLinked(added.length === 1 ? added[0]! : null);
  };
  // GitHub との接続の 3 つの操作は、どちらのルートの表にもある
  const connect = (
    <GithubConnect
      key="connect"
      client={client as unknown as RouteClient<"R9">}
      {...{ io, teamId, returnTo, ready, onLinked }}
      back={myWorkPath}
      home={{ wanted: created, label: created === null ? "screens.work.connectMore" : "screens.work.home.allow" }}
    />
  );
  const existing = (
    <div key="existing">
      <h3>{t("screens.work.home.existing")}</h3>
      <PrivateRepositoryChoice key={linked} {...{ client, io, teamId, returnTo }} words="screens.work" name="work_repository" registered={current === null ? [] : [current]} initial={linked}>
        {(picked) => (
          <p>
            <Button variant="primary" needsConnection={!io.online()} disabled={busy} onClick={() => onPick(picked)}>
              {t(submitLabel)}
            </Button>
          </p>
        )}
      </PrivateRepositoryChoice>
    </div>
  );
  return (
    <>
      {linked === null ? (
        <>
          <h3>{t("screens.work.home.title")}</h3>
          <HomePlan {...props} returnTo={returnTo} />
        </>
      ) : null}
      {/* 作成した後は、続きのボタンを作成のすぐ下に出す */}
      {created === null ? [existing, connect] : [connect, existing]}
    </>
  );
}

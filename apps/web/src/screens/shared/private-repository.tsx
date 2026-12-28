import { READERS_MAX } from "@nd-factory/contracts/operations";
import { type ReactNode, useMemo, useState } from "react";
import { Link } from "react-router";
import { githubSettingsPath } from "../../app/github-flow.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { type ReadSpec, type ScreenReadView, useScreenRead, valueOf } from "./read.ts";

// チームが結んだ GitHub App の導入から、非公開リポジトリを 1 つ選ぶ欄。ndf-home のリポジトリ（R14）と共有文書の置き場（R28）が使う。
// private でないものは理由を添えて選べなくし、選んだら、決める前に GitHub で読める人の数を出す

type Installation = ListRow<"github_installations.list">;

const NEW_REPOSITORY = "https://github.com/new?visibility=private";

const External = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

type Reading = { client: RouteClient<"R28"> | RouteClient<"R14">; io: ScreenIo; teamId: string; returnTo: string };
// 用途ごとの文言の組
type Words = { words: "screens.work" | "screens.sharedDocuments" };

// 選んだリポジトリを渡すと、GitHub で読める人の数も読む
function useInstallations({ client, io, teamId, returnTo }: Reading, readersOf?: string): ScreenReadView<Installation[]> {
  const spec = useMemo(
    (): ReadSpec<"R14", Installation[]> => ({
      reads: [{ op: "github_installations.list", item: { team_id: teamId, ...(readersOf === undefined ? {} : { readers_of: readersOf }) }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["github_installations.list"] ?? []) as Installation[],
    }),
    [teamId, readersOf, returnTo],
  );
  // 読む操作はどちらのルートの表にもある
  return useScreenRead(spec, client as RouteClient<"R14">, io);
}

// 選んだリポジトリを GitHub で読める人の数。会社の組織に置く人もいるので、伝えるだけで止めない
function Readers({ words, repository, children, ...reading }: Reading & Words & { repository: string; children: ReactNode }) {
  const { t } = useI18n();
  const read = useInstallations(reading, repository);
  if (read.kind === "loading") return <Loading />;
  const people = (valueOf(read) ?? []).find((i) => i.readers !== null)?.readers ?? null;
  return (
    <>
      <p role="status" data-part="readers">
        {people === null
          ? t(`${words}.readers.unknown`)
          : people <= 1
            ? t(`${words}.readers.one`)
            : t(people === READERS_MAX ? `${words}.readers.full` : `${words}.readers.many`, { people })}
      </p>
      {people !== null && people <= 1 ? null : (
        <p>
          <External href={`https://github.com/${repository}/settings/access`}>{t(`${words}.readers.open`)}</External>
        </p>
      )}
      {children}
    </>
  );
}

type Props = Reading &
  Words & {
    // 名前の重ならない、選ぶ欄の名前
    name: string;
    // もう登録していて選べないリポジトリ（共有文書ではプロジェクトのリポジトリ、ndf-home では今の ndf-home）
    registered?: readonly string[];
    // 初めに選んでおくリポジトリ。一覧に無いか、選べなければ何も選ばない
    initial?: string | null;
    // 選んだリポジトリを決めるボタン。読める人の数の後に出す
    children: (picked: string) => ReactNode;
  };

export function PrivateRepositoryChoice({ words, name, registered = [], initial = null, children, ...reading }: Props) {
  const { t } = useI18n();
  const read = useInstallations(reading);
  const [chosen, setChosen] = useState<string | null>(null);
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
  const usable = (valueOf(read) ?? []).filter((i) => i.state === "active");
  const isPrivate = new Set(usable.flatMap((i) => i.private_repositories));
  const taken = new Set(registered.map((repository) => repository.toLowerCase()));
  const repositories = [...new Set(usable.flatMap((i) => i.repositories))];
  const blockOf = (repository: string) => (!isPrivate.has(repository) ? t(`${words}.notPrivate`) : taken.has(repository.toLowerCase()) ? t(`${words}.taken`) : null);
  const picked = chosen ?? (initial !== null && repositories.includes(initial) && blockOf(initial) === null ? initial : null);
  return (
    <>
      {repositories.length === 0 ? (
        <p>{t(`${words}.noRepositories`)}</p>
      ) : (
        <fieldset className="nd-choices">
          <legend>{t(`${words}.choose`)}</legend>
          {repositories.map((repository) => {
            const block = blockOf(repository);
            return (
              <label key={repository}>
                <input type="radio" name={name} value={repository} checked={picked === repository} disabled={block !== null} onChange={() => setChosen(repository)} />
                <span>
                  {repository}
                  {block === null ? null : <small className="nd-note"> {block}</small>}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      {picked === null ? null : (
        <Readers key={picked} {...reading} words={words} repository={picked}>
          {children(picked)}
        </Readers>
      )}
      {/* ndf-home の設定は、作成と接続の入口を自分で出す */}
      {words === "screens.work" ? null : (
        <>
          <p>
            <Link to={githubSettingsPath(reading.teamId, reading.returnTo)}>{t(repositories.length === 0 ? `${words}.connect` : `${words}.connectMore`)}</Link>
          </p>
          <p>
            <External href={NEW_REPOSITORY}>{t(`${words}.new`)}</External>
          </p>
        </>
      )}
    </>
  );
}

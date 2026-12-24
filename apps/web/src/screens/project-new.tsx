import { useContext, useMemo, useState } from "react";
import { generatePath, Link, useLocation, useNavigate } from "react-router";
import { githubSettingsPath } from "../app/github-flow.ts";
import type { RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { FieldAlert, TextField } from "../ui/text-field.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { availableRepositories, INSTALLATION_STATES, installationsSpec } from "./project-new-github.tsx";
import { useBackToList, useCancel, useFromList } from "./settings/settings-pane.tsx";
import { PlaceList, PlaceRefusal, projectNames as placeProjectNames, useDocumentPlaces } from "./shared/document-places.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNote, AskDialog } from "./shared/settings-parts.tsx";

// 設定の「チーム」（R9）のプロジェクトの項目で開く、プロジェクトを作る欄。リポジトリの候補（主を 1 つ、サブを 0 以上）・名前・
// 割り当てるチーム（今のチーム）・GitHub App の導入の状態（web-screens.md の「決めたことと理由」）。主を先に選び、その名前を名前の欄に入れておく。
// 主にできる候補が 1 つなら選んでおく（fewer-actions.md の T3）。作るはつながってから押す操作で、確定すると作ったプロジェクトの設定（同じ項目）を開く。
// キャンセルは確かめずに閉じ、書きかけは呼び手へ渡して「入力に戻る」で開き直す（fewer-actions.md の確認の一覧の 26）。
// メンバーにはページへの導線を出さず、直に開いたら持ち主に頼むよう案内する。
// GitHub App を入れて結ぶ欄（project-new-github.tsx）は、登録できるリポジトリの有無によらず、GitHub との接続の項目に出す


const CREATE = "projects.create";

type Values = { name: string; primary_repository?: string; sub_repositories?: string[] };

/** 書きかけの入力。name は人が入れた名前で、入れていなければ null（主の名前を入れておく） */
export type ProjectDraft = { readonly name: string | null; readonly primary: string; readonly subs: readonly string[] };

/** 主のリポジトリの名前（owner/name の name）。名前の欄に入れておく @internal */
export const nameOfRepository = (repo: string): string => repo.slice(repo.indexOf("/") + 1);

type Props = RouteScreenProps<"R9"> & {
  // 開き直す書きかけ。新しく開くなら undefined
  initial?: ProjectDraft | undefined;
  // 書きかけのまま閉じるときに、その入力を渡す
  onKeep?: (draft: ProjectDraft) => void;
};

export function ProjectNewScreen({ client, io, role, frame, params, initial, onKeep }: Props) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const fromList = useFromList();
  const returnTo = `${location.pathname}?item=projects&new=1`;
  const teamId = params["teamId"] ?? "";
  const online = io.online();

  const spec = useMemo(() => installationsSpec(teamId, returnTo), [teamId, returnTo]);
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.projectNew.states.failed", reload: read.reload });
  const places = useDocumentPlaces(client, io, returnTo, action);
  const isPlace = (repo: string) => places.projectsOf(repo).length > 0;

  const [typed, setName] = useState<string | null>(initial?.name ?? null);
  const [chosenPrimary, setPrimary] = useState(initial?.primary ?? "");
  const [chosenSubs, setSubs] = useState<readonly string[]>(initial?.subs ?? []);
  // 最後に送ったリポジトリ。断られた理由に名前を出す
  const [sent, setSent] = useState<readonly string[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});

  const installations = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  // このチームで、もうメインになっているリポジトリと、そのプロジェクト（枠が読んだもの）。メインにできるのは 1 つのプロジェクトだけ（#775）
  const feed = useContext(SessionFeedContext);
  const projectNames = new Map(feed.projects.filter((p) => p.team_id === teamId).map((p) => [p.project_id, p.name ?? p.project_id]));
  const primaryIn = new Map(feed.repositories.flatMap((r) => (r.primary === true && projectNames.has(r.project_id) ? [[r.github_repo.toLowerCase(), projectNames.get(r.project_id)!] as const] : [])));
  // メインにしているプロジェクトの名前。無ければ undefined
  const primaryProjectOf = (repo: string) => primaryIn.get(repo.toLowerCase());
  const candidates = installations === null ? [] : availableRepositories(installations);
  const teamName = frame.teams?.find((team) => team.team_id === teamId)?.name ?? teamId;
  // 主にできる候補。1 つなら選んでおく
  const selectable = candidates.filter((repo) => !isPlace(repo) && primaryProjectOf(repo) === undefined);
  // 選んだ後に共有文書の置き場になったものは、選んでいないものとして扱う
  const primary = isPlace(chosenPrimary) ? "" : chosenPrimary !== "" ? chosenPrimary : selectable.length === 1 ? selectable[0]! : "";
  const subs = chosenSubs.filter((repo) => !isPlace(repo) && repo !== primary);
  const name = typed ?? (primary === "" ? "" : nameOfRepository(primary));
  const dirty = typed !== null || chosenPrimary !== "" || chosenSubs.length > 0;

  useUnsaved(dirty);

  const choosePrimary = (repo: string) => {
    setPrimary(repo);
    setSubs((list) => list.filter((r) => r !== repo));
  };
  const toggleSub = (repo: string, on: boolean) => setSubs((list) => (on ? [...list.filter((r) => r !== repo), repo] : list.filter((r) => r !== repo)));

  const submit = () => {
    const values: Values = { name, ...(primary === "" ? {} : { primary_repository: primary }), ...(subs.length === 0 ? {} : { sub_repositories: [...subs] }) };
    const invalid = fieldErrorsOf(checkFields(CREATE, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setSent([...(primary === "" ? [] : [primary]), ...subs]);
    action.run(CREATE, values, { ids: { team_id: teamId } }, "screens.projectSettings.states.created", (item) => {
      const projectId = item["project_id"];
      if (typeof projectId === "string") {
        const query = new URLSearchParams({ item: "projects", project: projectId });
        // 作成の欄を履歴に残さず、作ったプロジェクトの設定から「戻る」で一覧へ戻す
        navigate(`${generatePath(routePath("R9"), { teamId })}?${query}`, { replace: true, state: { created: true, fromList } });
      }
    });
  };

  const { back } = useBackToList("projects");
  const cancel = useCancel({
    busy: action.busy,
    onCancel: () => {
      back();
      if (dirty) onKeep?.({ name: typed, primary: chosenPrimary, subs: chosenSubs });
    },
  });

  // 入力の欄を出しているか。出していなければ取り消すものが無いので、「閉じる」だけを置く
  let filling = false;
  let body;
  if (role === "member") {
    // メンバーには作る操作を出さない（決定 120）
    body = (
      <section className="nd-empty" data-state="rows" data-member="">
        <p>{t("screens.projectNew.memberNote")}</p>
      </section>
    );
  } else if (read.kind === "loading" || places.loading) body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (installations === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (candidates.every((repo) => isPlace(repo) || primaryProjectOf(repo) !== undefined)) {
    const placed = candidates.filter(isPlace);
    const taken = placed.length === 0 ? "primary" : placed.length === candidates.length ? "places" : "primaryOrPlaces";
    const reason = installations.length === 0 ? "unlinked" : candidates.length === 0 ? "repositories" : taken;
    const otherTeams = (frame.teams ?? []).filter((team) => team.team_id !== teamId && team.my_role === "owner");
    body = (
      <section className="nd-empty" data-state="empty">
        <p>{t(`screens.projectNew.empty.${reason}`, { team: teamName })}</p>
        {placed.length === 0 ? null : <PlaceList repositories={placed} places={places} />}
        <Link className="nd-link-block" to={githubSettingsPath(teamId)}>
          {t("screens.projectNew.actions.addRepositories")}
        </Link>
        {otherTeams.map((team) => (
          <Link key={team.team_id} className="nd-link-block" to={`${generatePath(routePath("R9"), { teamId: team.team_id })}?item=projects&new=1`}>
            {t("screens.projectNew.actions.createIn", { team: team.name })}
          </Link>
        ))}
      </section>
    );
  } else {
    filling = true;
    const primaryError = errors["primary_repository"];
    const subsError = errors["sub_repositories"];
    body = (
      <div data-state="rows">
        <section aria-label={t("screens.projectNew.sections.repositories")} data-section="repositories">
          <fieldset className="nd-choices">
            <legend>{t("screens.projectNew.sections.repositories")}</legend>
            {candidates.map((repo) => (
              <div key={repo} className="nd-queue-row" data-candidate={repo}>
                <span>{repo}</span>
                {primaryProjectOf(repo) === undefined ? null : (
                  <span className="nd-note" data-part="primary-of">
                    {t("screens.projectNew.items.primaryOf", { project: primaryProjectOf(repo)! })}
                  </span>
                )}
                {isPlace(repo) ? (
                  <span className="nd-note" data-part="place-of">
                    {t("screens.documentPlaces.of", { project: placeProjectNames(places.projectsOf(repo)) })}
                  </span>
                ) : null}
                <label>
                  <input type="radio" name="primary_repository" value={repo} disabled={isPlace(repo) || primaryProjectOf(repo) !== undefined} checked={primary === repo} onChange={() => choosePrimary(repo)} />
                  <span>{t("screens.projectNew.items.primary")}</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    name="sub_repositories"
                    value={repo}
                    disabled={isPlace(repo) || primary === repo}
                    checked={subs.includes(repo)}
                    onChange={(event) => toggleSub(repo, event.target.checked)}
                  />
                  <span>{t("screens.projectNew.items.sub")}</span>
                </label>
              </div>
            ))}
          </fieldset>
          <FieldAlert field="primary_repository" errorKey={primaryError} />
          <FieldAlert field="sub_repositories" errorKey={subsError} />
        </section>
        {/* 主から入れておいた名前は、書きかけに数えない */}
        <TextField label={t("fields.projects_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} {...(typed === null ? { saved: name } : {})} />
        <DetailList items={[{ name: t("screens.projectNew.items.team"), value: teamName }]} />
        <section aria-label={t("screens.projectNew.sections.installations")} data-section="installations">
          <h2>{t("screens.projectNew.sections.installations")}</h2>
          <ul className="nd-queue">
            {installations.map((i) => (
              <li key={i.installation_id} className="nd-queue-row" data-installation={i.account}>
                <span>{i.account}</span>
                <StatusBadge tone={INSTALLATION_STATES[i.state].tone} labelKey={INSTALLATION_STATES[i.state].key} />
              </li>
            ))}
          </ul>
        </section>
        {places.refused ? <PlaceRefusal repositories={sent} places={places} /> : <ActionNote action={action} />}
      </div>
    );
  }

  return (
    <div ref={cancel.box}>
      <h2 tabIndex={-1} data-pane-title="">
        {t("routes.projectNew.title")}
      </h2>
      {body}
      <div className="nd-pane-actions">
        {filling ? (
          <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={action.left === null ? submit : action.recheck}>
            {t(action.left === null ? "screens.projectNew.actions.create" : "write.resume.recheck")}
          </Button>
        ) : null}
        <Button disabled={action.busy} onClick={cancel.request}>
          {t(filling ? "common.cancel" : "common.close")}
        </Button>
      </div>
      <AskDialog action={action} />
    </div>
  );
}

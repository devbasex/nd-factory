import { useCallback, useContext, useMemo, useState } from "react";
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
import { TextField } from "../ui/text-field.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { availableRepositories, INSTALLATION_STATES, installationsSpec } from "./project-new-github.tsx";
import { useBackToList, useCancel, useFromList } from "./settings/settings-pane.tsx";
import { PlaceList, PlaceRefusal, projectNames as placeProjectNames, useDocumentPlaces } from "./shared/document-places.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNote, AskDialog } from "./shared/settings-parts.tsx";

// 設定の「チーム」（R9）のプロジェクトの項目で開く、プロジェクトを作る欄。名前・割り当てるチーム（今のチーム）・GitHub App の導入の状態・
// リポジトリの候補（主を 1 つ、サブを 0 以上）（web-screens.md の「決めたことと理由」）。作るはつながってから押す操作で、
// 確定すると作ったプロジェクトの設定（同じ項目）を開く。
// メンバーには画面への導線を出さず、直に開いたら持ち主に頼むよう案内する。
// GitHub App を入れて結ぶ欄（project-new-github.tsx）は、登録できるリポジトリの有無によらず、GitHub との接続の項目に出す


const CREATE = "projects.create";

type Values = { name: string; primary_repository?: string; sub_repositories?: string[] };

// onChanged は、書いた後に、この欄を埋め込んだ画面の一覧を読み直す
export function ProjectNewScreen({ client, io, role, frame, params, onChanged }: RouteScreenProps<"R9"> & { onChanged?: () => void }) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const fromList = useFromList();
  const returnTo = `${location.pathname}?item=projects&new=1`;
  const teamId = params["teamId"] ?? "";
  const online = io.online();

  const spec = useMemo(() => installationsSpec(teamId, returnTo), [teamId, returnTo]);
  const read = useScreenRead(spec, client, io);
  const reloadInstallations = read.reload;
  const reload = useCallback(() => {
    reloadInstallations();
    onChanged?.();
  }, [reloadInstallations, onChanged]);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.projectNew.states.failed", reload });
  const places = useDocumentPlaces(client, io, returnTo, action);
  const isPlace = (repo: string) => places.projectsOf(repo).length > 0;

  const [name, setName] = useState("");
  const [chosenPrimary, setPrimary] = useState("");
  const [chosenSubs, setSubs] = useState<string[]>([]);
  // 選んだ後に共有文書の置き場になったものは、選んでいないものとして扱う
  const primary = isPlace(chosenPrimary) ? "" : chosenPrimary;
  const subs = chosenSubs.filter((repo) => !isPlace(repo));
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

  useUnsaved(primary !== "" || subs.length > 0);

  const choosePrimary = (repo: string) => {
    setPrimary(repo);
    setSubs((list) => list.filter((r) => r !== repo));
  };
  const toggleSub = (repo: string, on: boolean) => setSubs((list) => (on ? [...list.filter((r) => r !== repo), repo] : list.filter((r) => r !== repo)));

  const submit = () => {
    const values: Values = { name, ...(primary === "" ? {} : { primary_repository: primary }), ...(subs.length === 0 ? {} : { sub_repositories: subs }) };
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
  const cancel = useCancel({ dirty: name !== "" || primary !== "" || subs.length > 0, busy: action.busy, onCancel: back });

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
        <TextField label={t("fields.projects_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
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
          {primaryError === undefined ? null : (
            <p className="nd-error" role="alert" data-field-error="primary_repository">
              {t(primaryError)}
            </p>
          )}
          {subsError === undefined ? null : (
            <p className="nd-error" role="alert" data-field-error="sub_repositories">
              {t(subsError)}
            </p>
          )}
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
      {cancel.dialog}
      <AskDialog action={action} />
    </div>
  );
}

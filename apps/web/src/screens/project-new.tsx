import { useContext, useMemo, useState } from "react";
import { generatePath, useLocation, useNavigate } from "react-router";
import type { ListRow, RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { unregisteredRepos } from "./local/new-session.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { INSTALLATION_STATES } from "./project-new-github.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";

// 設定の「チーム」（R9）のプロジェクトの項目で開く、プロジェクトを作る欄。名前・割り当てるチーム（今のチーム）・GitHub App の導入の状態・
// リポジトリの候補（主を 1 つ、サブを 0 以上）（web-screens.md の「決めたことと理由」）。作るはつながってから押す操作で、
// 確定すると作ったプロジェクトの設定（同じ項目）を開く。
// メンバーには画面への導線を出さず、直に開いたら持ち主に頼むよう案内する。
// GitHub App を入れて結ぶ欄（project-new-github.tsx）は、登録できるリポジトリの有無によらず、GitHub との接続の項目に出す

type Installation = ListRow<"github_installations.list">;

const CREATE = "projects.create";

type Values = { name: string; primary_repository?: string; sub_repositories?: string[] };

export function ProjectNewScreen({ client, io, role, frame, params }: RouteScreenProps<"R9">) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const returnTo = `${location.pathname}?item=projects&new=1`;
  const teamId = params["teamId"] ?? "";
  const online = io.online();

  const spec = useMemo(
    (): ReadSpec<"R9", Installation[]> => ({
      reads: [{ op: "github_installations.list", item: { team_id: teamId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["github_installations.list"] ?? []) as Installation[],
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.projectNew.states.failed", reload: read.reload });

  const [name, setName] = useState("");
  const [primary, setPrimary] = useState("");
  const [subs, setSubs] = useState<string[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});

  const installations = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  // このチームのプロジェクトに登録済みのリポジトリ（枠が読んだもの）
  const feed = useContext(SessionFeedContext);
  const teamProjects = new Set(feed.projects.filter((p) => p.team_id === teamId).map((p) => p.project_id));
  const registered = feed.repositories.filter((r) => teamProjects.has(r.project_id)).map((r) => r.github_repo);
  // 登録の候補は、使える導入の対象のリポジトリのうち、まだプロジェクトに無いもの
  const candidates = installations === null ? [] : unregisteredRepos([...new Set(installations.filter((i) => i.state === "active").flatMap((i) => i.repositories))], registered);
  const teamName = frame.teams?.find((team) => team.team_id === teamId)?.name ?? teamId;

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
    action.run(CREATE, values, { ids: { team_id: teamId } }, "screens.projectSettings.states.created", (item) => {
      const projectId = item["project_id"];
      if (typeof projectId === "string") {
        const query = new URLSearchParams({ item: "projects", project: projectId });
        navigate(`${generatePath(routePath("R9"), { teamId })}?${query}`, { state: { created: true } });
      }
    });
  };

  let body;
  if (role === "member") {
    // メンバーには作る操作を出さない（決定 120）
    body = (
      <section className="nd-empty" data-state="rows" data-member="">
        <p>{t("screens.projectNew.memberNote")}</p>
      </section>
    );
  } else if (read.kind === "loading") body = <Loading />;
  else if (read.kind === "error") body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
  else if (installations === null) body = <EmptyState kind="offlineNotCached" nextTo="/" />;
  else if (installations.length === 0 || candidates.length === 0) {
    body = (
      <section className="nd-empty" data-state="empty">
        <p>{t(installations.length === 0 ? "screens.projectNew.empty.installations" : "screens.projectNew.empty.repositories")}</p>
      </section>
    );
  } else {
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
                <label className="nd-choice">
                  <input type="radio" name="primary_repository" value={repo} checked={primary === repo} onChange={() => choosePrimary(repo)} />
                  <span>{t("screens.projectNew.items.primary")}</span>
                </label>
                <label className="nd-choice">
                  <input
                    type="checkbox"
                    name="sub_repositories"
                    value={repo}
                    disabled={primary === repo}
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
        <section data-create="">
          {action.note === null ? null : (
            <p className="nd-note" role={action.note.alert ? "alert" : "status"} data-part="note">
              {t(action.note.key)}
            </p>
          )}
          {action.left === null ? (
            <p>
              <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={submit}>
                {t("screens.projectNew.actions.create")}
              </Button>
            </p>
          ) : (
            <p>
              <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={action.recheck}>
                {t("write.resume.recheck")}
              </Button>
            </p>
          )}
        </section>
      </div>
    );
  }

  return (
    <>
      <h2>{t("routes.projectNew.title")}</h2>
      {body}
      <ConfirmDialog
        open={action.blind}
        title={t("write.blind.title")}
        body={t("write.blind.body")}
        confirmLabel={t("write.blind.action")}
        onConfirm={action.sendBlind}
        onClose={action.dropBlind}
      />
    </>
  );
}

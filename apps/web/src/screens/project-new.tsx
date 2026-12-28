import { type ReactNode, useContext, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { githubSettingsPath } from "../app/github-flow.ts";
import type { RouteScreenProps } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { projectSettingsPath, projectsPath } from "../routes/route-table.ts";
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
import { type DocumentPlaces, isPlaceRefusal, PlaceList, PlaceRefusal, projectNames as placeProjectNames, useDocumentPlaces } from "./shared/document-places.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNote, AskDialog } from "./shared/settings-parts.tsx";

// プロジェクトを作る欄（R27）。リポジトリの候補（主を 1 つ、サブを 0 以上）・名前・
// 割り当てるチーム（今のチーム）・GitHub App の導入の状態（web-screens.md の「決めたことと理由」）。主を先に選び、その名前を名前の欄に入れておく。
// 主にできる候補が 1 つなら選んでおく（fewer-actions.md の T3）。作るはつながってから押す操作で、確定すると作ったプロジェクトの設定を開く。
// キャンセルは確かめずに閉じ、書きかけは呼び手へ渡して「入力に戻る」で開き直す（fewer-actions.md の確認の一覧の 26）。
// メンバーにはページへの導線を出さず、直に開いたら持ち主に頼むよう案内する。
// GitHub App を入れて結ぶ欄（project-new-github.tsx）は、登録できるリポジトリの有無によらず、GitHub との接続の項目に出す


const CREATE = "projects.create";

type Values = { name: string; primary_repository?: string; sub_repositories?: string[] };

/** 書きかけの入力。name は人が入れた名前で、入れていなければ null（主の名前を入れておく） */
export type ProjectDraft = { readonly name: string | null; readonly primary: string; readonly subs: readonly string[] };

const NO_DRAFT: ProjectDraft = { name: null, primary: "", subs: [] };
const isDirty = ({ name, primary, subs }: ProjectDraft): boolean => name !== null || primary !== "" || subs.length > 0;

/** 主のリポジトリの名前（owner/name の name）。名前の欄に入れておく @internal */
export const nameOfRepository = (repo: string): string => repo.slice(repo.indexOf("/") + 1);

type Props = RouteScreenProps<"R27"> & {
  // 閉じて戻る一覧の path
  list: string;
  // 開き直す書きかけ。新しく開くなら undefined
  initial?: ProjectDraft | undefined;
  // 書きかけのまま閉じるときに、その入力を渡す
  onKeep?: (draft: ProjectDraft) => void;
  // キャンセルで閉じたとき
  onCancel?: () => void;
};

type Installations = Parameters<typeof availableRepositories>[0];

/** 登録できる候補のリポジトリと、選べないわけ（ほかのプロジェクトのメイン・共有文書の置き場） */
type Candidates = {
  installations: Installations;
  all: readonly string[];
  // メインにできる候補
  selectable: readonly string[];
  isPlace: (repo: string) => boolean;
  // メインにしているプロジェクトの名前。無ければ undefined
  primaryProjectOf: (repo: string) => string | undefined;
  places: DocumentPlaces;
};

/** このチームで、もうメインになっているリポジトリと、そのプロジェクト（枠が読んだもの）。メインにできるのは 1 つのプロジェクトだけ（#775） */
function usePrimaryProjects(teamId: string): Candidates["primaryProjectOf"] {
  const feed = useContext(SessionFeedContext);
  const projectNames = new Map(feed.projects.filter((p) => p.team_id === teamId).map((p) => [p.project_id, p.name ?? p.project_id]));
  const primaryIn = new Map(feed.repositories.flatMap((r) => (r.primary === true && projectNames.has(r.project_id) ? [[r.github_repo.toLowerCase(), projectNames.get(r.project_id)!] as const] : [])));
  return (repo) => primaryIn.get(repo.toLowerCase());
}

function candidatesOf(installations: Installations, places: DocumentPlaces, primaryProjectOf: Candidates["primaryProjectOf"]): Candidates {
  const all = availableRepositories(installations);
  const isPlace = (repo: string) => places.projectsOf(repo).length > 0;
  return { installations, all, selectable: all.filter((repo) => !isPlace(repo) && primaryProjectOf(repo) === undefined), isPlace, primaryProjectOf, places };
}

type Choice = { name: string; primary: string; subs: readonly string[] };

/** 書きかけから決まる、今の選び方。選んだ後に共有文書の置き場になったものは、選んでいないものとして扱う */
function choiceOf(draft: ProjectDraft, { selectable, isPlace }: Candidates): Choice {
  // 主にできる候補が 1 つなら選んでおく
  const only = selectable.length === 1 ? selectable[0]! : "";
  const primary = isPlace(draft.primary) ? "" : draft.primary === "" ? only : draft.primary;
  return {
    name: draft.name ?? (primary === "" ? "" : nameOfRepository(primary)),
    primary,
    subs: draft.subs.filter((repo) => !isPlace(repo) && repo !== primary),
  };
}

const valuesOf = ({ name, primary, subs }: Choice): Values => ({
  name,
  ...(primary === "" ? {} : { primary_repository: primary }),
  ...(subs.length === 0 ? {} : { sub_repositories: [...subs] }),
});

type ReadKind = ReturnType<typeof useScreenRead>["kind"];

/** 候補を出せないわけ。出せるなら null */
type Unready = "member" | "loading" | "error" | "notFound" | "offline";

function unreadyOf(role: Props["role"], read: ReadKind, placesLoading: boolean): Unready | null {
  if (role === "member") return "member";
  if (read === "loading" || placesLoading) return "loading";
  if (read === "held") return "notFound";
  return read === "rows" || read === "empty" ? null : read;
}

function UnreadyBody({ unready, onRetry }: { unready: Unready; onRetry: () => void }) {
  const { t } = useI18n();
  switch (unready) {
    case "member":
      // メンバーには作る操作を出さない（決定 120）
      return (
        <section className="nd-empty" data-state="rows" data-member="">
          <p>{t("screens.projectNew.memberNote")}</p>
        </section>
      );
    case "loading":
      return <Loading />;
    case "error":
      return <ErrorNotice code="unavailable" onRetry={onRetry} />;
    case "notFound":
      return <EmptyState kind="notFound" nextTo="/" />;
    case "offline":
      return <EmptyState kind="offlineNotCached" nextTo="/" />;
  }
}

type NoCandidateReason = "unlinked" | "repositories" | "primary" | "places" | "primaryOrPlaces";

function noCandidateReason({ installations, all }: Candidates, placed: readonly string[]): NoCandidateReason {
  if (installations.length === 0) return "unlinked";
  if (all.length === 0) return "repositories";
  if (placed.length === 0) return "primary";
  return placed.length === all.length ? "places" : "primaryOrPlaces";
}

/** メインにできるものが無いときの、わけと次に開く所 */
function NoCandidates({ candidates, teamId, teamName, teams }: { candidates: Candidates; teamId: string; teamName: string; teams: Props["frame"]["teams"] }) {
  const { t } = useI18n();
  const placed = candidates.all.filter(candidates.isPlace);
  const reason = noCandidateReason(candidates, placed);
  const otherTeams = (teams ?? []).filter((team) => team.team_id !== teamId && team.my_role === "owner");
  return (
    <section className="nd-empty" data-state="empty" data-reason={reason}>
      <p>{t(`screens.projectNew.empty.${reason}`, { team: teamName })}</p>
      {placed.length === 0 ? null : <PlaceList repositories={placed} places={candidates.places} />}
      <Link className="nd-link-block" to={githubSettingsPath(teamId, projectsPath(teamId, true))}>
        {t("screens.projectNew.actions.addRepositories")}
      </Link>
      {otherTeams.map((team) => (
        <Link key={team.team_id} className="nd-link-block" to={projectsPath(team.team_id, true)}>
          {t("screens.projectNew.actions.createIn", { team: team.name })}
        </Link>
      ))}
    </section>
  );
}

type Choosing = { choice: Choice; candidates: Candidates; onPrimary: (repo: string) => void; onSub: (repo: string, on: boolean) => void };

/** 候補の 1 行。選べないなら、わけを添える */
function CandidateRow({ repo, choice, candidates, onPrimary, onSub }: Choosing & { repo: string }) {
  const { t } = useI18n();
  const primaryProject = candidates.primaryProjectOf(repo);
  const place = candidates.isPlace(repo);
  const isPrimary = choice.primary === repo;
  return (
    <div className="nd-queue-row" data-candidate={repo}>
      <span>{repo}</span>
      {primaryProject === undefined ? null : (
        <span className="nd-note" data-part="primary-of">
          {t("screens.projectNew.items.primaryOf", { project: primaryProject })}
        </span>
      )}
      {place ? (
        <span className="nd-note" data-part="place-of">
          {t("screens.documentPlaces.of", { project: placeProjectNames(candidates.places.projectsOf(repo)) })}
        </span>
      ) : null}
      <label>
        <input type="radio" name="primary_repository" value={repo} disabled={place || primaryProject !== undefined} checked={isPrimary} onChange={() => onPrimary(repo)} />
        <span>{t("screens.projectNew.items.primary")}</span>
      </label>
      <label>
        <input type="checkbox" name="sub_repositories" value={repo} disabled={place || isPrimary} checked={choice.subs.includes(repo)} onChange={(event) => onSub(repo, event.target.checked)} />
        <span>{t("screens.projectNew.items.sub")}</span>
      </label>
    </div>
  );
}

function RepositoryFields({ errors, ...choosing }: Choosing & { errors: FieldErrors }) {
  const { t } = useI18n();
  return (
    <section aria-label={t("screens.projectNew.sections.repositories")} data-section="repositories">
      <fieldset className="nd-choices">
        <legend>{t("screens.projectNew.sections.repositories")}</legend>
        {choosing.candidates.all.map((repo) => (
          <CandidateRow key={repo} repo={repo} {...choosing} />
        ))}
      </fieldset>
      <FieldAlert field="primary_repository" errorKey={errors["primary_repository"]} />
      <FieldAlert field="sub_repositories" errorKey={errors["sub_repositories"]} />
    </section>
  );
}

/** GitHub App の導入の状態 */
function InstallationList({ installations }: { installations: Installations }) {
  const { t } = useI18n();
  return (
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
  );
}

type ProjectFieldsProps = Choosing & {
  errors: FieldErrors;
  // 名前を人が入れたか
  typed: boolean;
  onName: (name: string) => void;
  teamName: string;
  // 送った後の知らせ
  children: ReactNode;
};

/** 入力の欄 */
function ProjectFields({ typed, onName, teamName, children, ...repositories }: ProjectFieldsProps) {
  const { t } = useI18n();
  const { choice, candidates, errors } = repositories;
  return (
    <div data-state="rows">
      <RepositoryFields {...repositories} />
      {/* 主から入れておいた名前は、書きかけに数えない */}
      <TextField label={t("fields.projects_create.name.label")} value={choice.name} onChange={onName} errorKey={errors["name"]} {...(typed ? {} : { saved: choice.name })} />
      <DetailList items={[{ name: t("screens.projectNew.items.team"), value: teamName }]} />
      <InstallationList installations={candidates.installations} />
      {children}
    </div>
  );
}

/** 「作成」。前に送った件が残っていれば、その件の確かめ直しにする */
function CreateButton({ action, online, onCreate }: { action: SettingsAction; online: boolean; onCreate: () => void }) {
  const { t } = useI18n();
  const left = action.left !== null;
  return (
    <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={left ? action.recheck : onCreate}>
      {t(left ? "write.resume.recheck" : "screens.projectNew.actions.create")}
    </Button>
  );
}

export function ProjectNewScreen({ client, io, role, frame, params, list, initial, onKeep, onCancel }: Props) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const fromList = useFromList();
  const teamId = params["teamId"] ?? "";
  const returnTo = projectsPath(teamId, true);
  const online = io.online();

  const spec = useMemo(() => installationsSpec<"R27">(teamId, returnTo), [teamId, returnTo]);
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.projectNew.states.failed", reload: read.reload });
  const places = useDocumentPlaces(client, io, returnTo, isPlaceRefusal(action.note?.key));

  const [draft, setDraft] = useState<ProjectDraft>(initial ?? NO_DRAFT);
  // 最後に送ったリポジトリ。断られた理由に名前を出す
  const [sent, setSent] = useState<readonly string[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});

  const installations = read.kind === "rows" || read.kind === "empty" ? read.value : [];
  const candidates = candidatesOf(installations, places, usePrimaryProjects(teamId));
  const choice = choiceOf(draft, candidates);
  const teamName = frame.teams?.find((team) => team.team_id === teamId)?.name ?? teamId;
  const dirty = isDirty(draft);

  useUnsaved(dirty);

  const setName = (name: string) => setDraft((now) => ({ ...now, name }));
  const choosePrimary = (repo: string) => setDraft((now) => ({ ...now, primary: repo, subs: now.subs.filter((r) => r !== repo) }));
  const toggleSub = (repo: string, on: boolean) => setDraft((now) => ({ ...now, subs: [...now.subs.filter((r) => r !== repo), ...(on ? [repo] : [])] }));

  const submit = () => {
    const values = valuesOf(choice);
    const invalid = fieldErrorsOf(checkFields(CREATE, values));
    if (invalid !== null) {
      setErrors(invalid);
      return;
    }
    setErrors({});
    setSent([choice.primary, ...choice.subs].filter((repo) => repo !== ""));
    action.run(CREATE, values, { ids: { team_id: teamId } }, "screens.projectSettings.states.created", (item) => {
      const projectId = item["project_id"];
      if (typeof projectId === "string") {
        // 作成の欄を履歴に残さず、作ったプロジェクトの設定から「戻る」で一覧へ戻す
        navigate(projectSettingsPath(projectId), { replace: true, state: { created: true, fromList } });
      }
    });
  };

  const { back } = useBackToList(list);
  const cancel = useCancel({
    busy: action.busy,
    onCancel: () => {
      back();
      onCancel?.();
      if (dirty) onKeep?.(draft);
    },
  });

  const unready = unreadyOf(role, read.kind, places.loading);
  // 入力の欄を出しているか。出していなければ取り消すものが無いので、「閉じる」だけを置く
  const filling = unready === null && candidates.selectable.length > 0;

  return (
    <div ref={cancel.box}>
      <h2 tabIndex={-1} data-pane-title="">
        {t("routes.projectNew.title")}
      </h2>
      {unready === null ? null : <UnreadyBody unready={unready} onRetry={read.reload} />}
      {unready !== null || filling ? null : <NoCandidates candidates={candidates} teamId={teamId} teamName={teamName} teams={frame.teams} />}
      {filling ? (
        <ProjectFields choice={choice} candidates={candidates} errors={errors} onPrimary={choosePrimary} onSub={toggleSub} typed={draft.name !== null} onName={setName} teamName={teamName}>
          {places.refused ? <PlaceRefusal repositories={sent} places={places} /> : <ActionNote action={action} />}
        </ProjectFields>
      ) : null}
      <div className="nd-pane-actions">
        {filling ? <CreateButton action={action} online={online} onCreate={submit} /> : null}
        <Button disabled={action.busy} onClick={cancel.request}>
          {t(filling ? "common.cancel" : "common.close")}
        </Button>
      </div>
      <AskDialog action={action} />
    </div>
  );
}

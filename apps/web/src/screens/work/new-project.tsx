import { HANDOVER_BODY_MAX, HANDOVER_TITLE_MAX } from "@nd-factory/contracts/rows/local";
import { type HandoverFinding, handoverDigest, handoverFindings } from "@nd-factory/core/handover-check";
import { useContext, useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { availableRepositories } from "../project-new-github.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { composedTexts, FindingList, useRepositoryPrivate } from "./hand.tsx";

// テーマの画面の「新しいプロジェクトにする」（docs/nd-factory/detail/work-repository.md の「新しいプロジェクトにする」）。
// 名前・チーム・リポジトリ・最初の Issue の文を 1 つの欄で決める。渡す前の検査と読んだ印は、既存のプロジェクトへ伝える欄と同じもの（handover-check）を使う。
// 人が「読みました」に印を付けるまで、プロジェクトも Issue も作らない。押すと、プロジェクトを作り（projects.create）、そのメインのリポジトリへ最初の Issue を 1 件渡す（consultations.hand）。
// プロジェクトができた後に Issue の作成に失敗しても、プロジェクトは残し、Issue だけをやり直せる

type Installation = ListRow<"github_installations.list">;
type Handover = NonNullable<NonNullable<ListRow<"session_containers.list">["consultation"]>["handover"]>;
type Created = {
  readonly projectId: string;
  readonly name: string;
  readonly repository: string;
};

/** チームの GitHub App の導入。読んでいる間は null、読めなければ空 */
function useInstallations(client: RouteClient<"R24">, teamId: string, online: boolean): readonly Installation[] | null {
  const [read, setRead] = useState<{
    teamId: string;
    rows: readonly Installation[];
  } | null>(null);
  const asks = online && teamId !== "";
  useEffect(() => {
    if (!asks) return;
    return untilCleanup(
      client.call("github_installations.list", [{ team_id: teamId }]),
      (reply) => {
        const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
        setRead({ teamId, rows: first?.ok === true ? first.items : [] });
      },
      () => setRead({ teamId, rows: [] }),
    );
  }, [client, asks, teamId]);
  return asks && read?.teamId === teamId ? read.rows : null;
}

type NewProjectProps = {
  client: RouteClient<"R24">;
  io: ScreenIo;
  machineId: string;
  sessionId: string;
  // 自分が席を持つチーム（枠が読んだもの）。作れるのは持ち主のチームだけ
  teams: FrameState["teams"];
  // 相談の仕事のリポジトリ（owner/name）と、テーマの theme.md・フォルダ・文書のパス。渡す文とプロジェクトの名前に書いてあれば渡せない
  workRepository: string;
  paths: readonly string[];
  // 相談から最後に渡したもの。結果は既存のプロジェクトへ伝える欄に出る
  handover: Handover | null;
};

/** 新しいプロジェクトにする欄 */
export function NewProjectPanel({ client, io, machineId, sessionId, teams, workRepository, paths, handover }: NewProjectProps) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const online = io.online();
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.newProject.failed", reload: feed.reload });
  // 1 人だけのチームは、プロジェクトを移せない（I37）。そこに作ると、後からチームへ移せないので選ばせない
  const ownTeams = (teams ?? []).filter((team) => team.my_role === "owner" && team.solo !== true);
  const [name, setName] = useState("");
  const [teamId, setTeamId] = useState("");
  const [repository, setRepository] = useState("");
  const [draft, setDraft] = useState({ title: "", body: "" });
  // 作ったプロジェクト。あれば、名前・チーム・リポジトリは変えず、Issue だけをやり直す
  const [created, setCreated] = useState<Created | null>(null);
  const installations = useInstallations(client, created === null ? teamId : "", online);
  // 選べるのは、チームの導入で読めるリポジトリのうち、仕事のリポジトリと、見えるプロジェクトのメインでないもの
  const primaries = new Set(feed.repositories.filter((r) => r.primary === true).map((r) => r.github_repo.toLowerCase()));
  const candidates = (installations === null ? [] : availableRepositories(installations)).filter((repo) => repo.toLowerCase() !== workRepository.toLowerCase() && !primaries.has(repo.toLowerCase()));
  const chosen = created?.repository ?? (candidates.includes(repository) ? repository : "");
  // 作る前は導入が読んだ公開の範囲、作った後は登録したリポジトリの今の範囲を読み直す。変われば読んだ印は外れる
  const registeredPrivate = useRepositoryPrivate(client, created?.projectId ?? "", created?.repository ?? "", online);
  const isPrivate = created !== null ? registeredPrivate : chosen === "" || installations === null ? null : installations.some((i) => i.private_repositories.includes(chosen));
  const projectName = created?.name ?? name.trim();
  const texts = useMemo(() => composedTexts([draft], null), [draft]);
  // 検査は既存のプロジェクトへ伝えるときと同じ。プロジェクトの名前も、送信先のチームに見えるので同じ形で調べる
  const findings = useMemo(() => handoverFindings(texts, { workRepository, paths }), [texts, workRepository, paths]);
  const nameFindings = useMemo(() => handoverFindings({ issues: [{ title: projectName, body: "" }], mvv: null }, { workRepository, paths }), [projectName, workRepository, paths]);
  const fromName = new Set<HandoverFinding>([...nameFindings.blocked, ...nameFindings.review]);
  const where = (f: HandoverFinding) => (fromName.has(f) ? t("screens.work.newProject.whereName") : t("screens.work.hand.where", { n: f.at + 1 }));
  const blocked = [...nameFindings.blocked, ...findings.blocked];
  // 読んだ印は、Issue の要約値（既存のプロジェクトへ伝えるときと同じもの）に、プロジェクトの名前とチームを添えたもの。どれかが変われば外れる
  const digest = chosen === "" || isPrivate === null ? null : handoverDigest({ repository: chosen, private: isPrivate, texts });
  const mark = digest === null ? null : JSON.stringify([digest, projectName, teamId]);
  const [read, setRead] = useState<string | null>(null);
  const marked = mark !== null && read === mark;
  const filledIn = projectName !== "" && texts.issues.every((i) => i.title !== "" && i.body.trim() !== "");
  // 渡している間と、作ったプロジェクトへ Issue ができた後は押させない。二重に作らない
  const handing = handover?.state === "waiting" || handover?.state === "creating";
  const done = created !== null && handover?.project_id === created.projectId && handover.state === "created";
  const ready = marked && blocked.length === 0 && filledIn && !action.busy && !handing && !done;

  const hand = (target: Created, targetPrivate: boolean) => {
    if (digest === null) return;
    action.run(
      "consultations.hand",
      {
        project_id: target.projectId,
        repository: target.repository,
        private: targetPrivate,
        texts,
        read: digest,
      },
      { ids: { machine_id: machineId, session_id: sessionId } },
      "screens.work.hand.sent",
    );
  };
  const send = () => {
    if (!ready || isPrivate === null) return;
    if (created !== null) {
      hand(created, isPrivate);
      return;
    }
    action.run("projects.create", { name: projectName, primary_repository: chosen }, { ids: { team_id: teamId } }, "screens.work.newProject.created", (item) => {
      const projectId = item["project_id"];
      if (typeof projectId !== "string") return;
      const next = { projectId, name: projectName, repository: chosen };
      setCreated(next);
      hand(next, isPrivate);
    });
  };

  return (
    <section className="nd-consult-diff" data-part="new-project" aria-label={t("screens.work.newProject.title")}>
      <h3>{t("screens.work.newProject.title")}</h3>
      <p className="nd-note">{t("screens.work.newProject.lead")}</p>
      {created === null ? (
        <>
          <TextField label={t("fields.projects_create.name.label")} value={name} maxLength={100} onChange={setName} />
          {ownTeams.length === 0 ? (
            <p className="nd-note" data-part="new-project-no-team">
              {t("screens.work.newProject.noTeam")}
            </p>
          ) : (
            <SelectField
              label={t("screens.work.newProject.team")}
              value={teamId}
              options={[
                { value: "", label: t("screens.work.hand.choose") },
                ...ownTeams.map((team) => ({
                  value: team.team_id,
                  label: team.name,
                })),
              ]}
              onChange={setTeamId}
            />
          )}
          {teamId === "" ? null : installations === null ? (
            <p className="nd-note">{t("screens.work.newProject.reading")}</p>
          ) : candidates.length === 0 ? (
            <p className="nd-note" data-part="new-project-no-repository">
              {t("screens.work.newProject.noRepository")}
            </p>
          ) : (
            <SelectField label={t("screens.work.newProject.repository")} value={chosen} options={[{ value: "", label: t("screens.work.hand.choose") }, ...candidates.map((repo) => ({ value: repo, label: repo }))]} onChange={setRepository} />
          )}
        </>
      ) : (
        <p role="status" data-part="new-project-created">
          {t("screens.work.newProject.made", {
            name: created.name,
            repository: created.repository,
          })}
        </p>
      )}
      {isPrivate === null ? null : (
        <div data-part="hand-readers">
          <p>
            {t("screens.work.hand.readers", {
              team: ownTeams.find((team) => team.team_id === teamId)?.name ?? teamId,
            })}
          </p>
          {isPrivate ? null : (
            <p role="alert" data-part="hand-public">
              {t("screens.work.hand.public")}
            </p>
          )}
        </div>
      )}
      <fieldset data-part="hand-issue">
        <legend>{t("screens.work.newProject.issue")}</legend>
        <TextField label={t("screens.work.hand.issueTitle")} value={draft.title} maxLength={HANDOVER_TITLE_MAX} onChange={(title) => setDraft({ ...draft, title })} />
        <TextField label={t("screens.work.hand.issueBody")} value={draft.body} maxLength={HANDOVER_BODY_MAX} multiline secret onChange={(body) => setDraft({ ...draft, body })} />
      </fieldset>
      <FindingList findings={blocked} labelKey="blocked" where={where} />
      <FindingList findings={[...nameFindings.review, ...findings.review]} labelKey="review" where={where} />
      <section data-part="hand-preview" aria-label={t("screens.work.hand.preview")}>
        <h4>{t("screens.work.hand.preview")}</h4>
        <div className="nd-scroll nd-code" tabIndex={0}>
          <pre>{`${texts.issues[0]!.title}\n\n${texts.issues[0]!.body}`}</pre>
        </div>
      </section>
      <label>
        <input type="checkbox" data-part="hand-read" checked={marked} disabled={mark === null} onChange={(event) => setRead(event.target.checked ? mark : null)} /> {t("screens.work.hand.read")}
      </label>
      <p className="nd-consult-acts">
        <Button variant="primary" needsConnection={!online} disabled={!ready} onClick={send}>
          {t(created === null ? "screens.work.newProject.send" : "screens.work.newProject.retry")}
        </Button>
      </p>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </section>
  );
}

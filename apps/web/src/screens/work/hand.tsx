import { HANDOVER_BODY_MAX, HANDOVER_ISSUES_MAX, HANDOVER_TITLE_MAX, type HandoverTexts, MVV_PREREQUISITE } from "@nd-factory/contracts/rows/local";
import { type HandoverFinding, handoverDigest, handoverFindings } from "@nd-factory/core/handover-check";
import { useContext, useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { GithubRef } from "../../ui/github-ref.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { untilCleanup } from "../shared/until-cleanup.ts";

// テーマの画面の「既存のプロジェクトへ伝える」（docs/nd-factory/detail/work-repository.md の「既存のプロジェクトへ伝える」）。
// 送信先・読める人・渡す文・読んだ印を出し、渡す前に形を調べる。人が「読みました」に印を付けた後に、文・送信先・公開の範囲のどれかが変わると、印は外れる。
// 押すと、本人のマシンの nd ランタイムが、本人の GitHub のログインで、読んだ文のまま Issue を作る。Issue には ndf-home のリポジトリもテーマも書かない

type ContainerRow = ListRow<"session_containers.list">;
type Handover = NonNullable<NonNullable<ContainerRow["consultation"]>["handover"]>;
type Draft = { title: string; body: string };

const EMPTY: Draft = { title: "", body: "" };

/** 人が書いた欄から、渡す文を組む。方針の見直しを頼むなら、ほかの本文の末尾に前提の行を付ける。人はこの文をそのまま読む @internal */
export function composedTexts(issues: readonly Draft[], mvv: Draft | null): HandoverTexts {
  return {
    issues: issues.map(({ title, body }) => ({ title: title.trim(), body: mvv === null ? body : `${body}${MVV_PREREQUISITE}` })),
    mvv: mvv === null ? null : { title: mvv.title.trim(), body: mvv.body },
  };
}

const filled = ({ issues, mvv }: HandoverTexts): boolean => [...issues, ...(mvv === null ? [] : [mvv])].every((t) => t.title !== "" && t.body.trim() !== "");

/** 送信先の公開の範囲。読んでいる間は null、読めなければ公開とみなす。新しいプロジェクトにする欄も、作った後に使う */
export function useRepositoryPrivate(client: RouteClient<"R24">, projectId: string, repository: string, online: boolean): boolean | null {
  const [read, setRead] = useState<{ key: string; isPrivate: boolean } | null>(null);
  const key = `${projectId} ${repository}`;
  const asks = online && projectId !== "" && repository !== "";
  useEffect(() => {
    if (!asks) return;
    return untilCleanup(
      client.call("repositories.get", [{ project_id: projectId, repository }]),
      (reply) => {
        const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
        setRead({ key, isPrivate: first?.ok === true && first.item.private });
      },
      () => setRead({ key, isPrivate: false }),
    );
  }, [client, asks, projectId, repository, key]);
  return asks && read?.key === key ? read.isPrivate : null;
}

type HandProps = {
  client: RouteClient<"R24">;
  io: ScreenIo;
  machineId: string;
  sessionId: string;
  // 相談の ndf-home のリポジトリ（owner/name）と、テーマの theme.md・フォルダ・文書のパス。渡す文に書いてあれば渡せない
  workRepository: string;
  workProjectId: string;
  paths: readonly string[];
  handover: Handover | null;
  // 相談の会話へ文を送る。会話がまだ開いていなければ null
  ask: ((text: string) => void) | null;
};

/** 見つけたものの一覧。where は見つけた所の文言（既定は何件目の文か）。新しいプロジェクトにする欄も使う */
export function FindingList({ findings, labelKey, where }: { findings: readonly HandoverFinding[]; labelKey: "blocked" | "review"; where?: (f: HandoverFinding) => string }) {
  const { t } = useI18n();
  const whereOf = where ?? ((f: HandoverFinding) => (f.at === -1 ? t("screens.work.hand.whereMvv") : t("screens.work.hand.where", { n: f.at + 1 })));
  if (findings.length === 0) return null;
  return (
    <div data-part={`hand-${labelKey}`} {...(labelKey === "blocked" ? { role: "alert" } : {})}>
      <p>{t(`screens.work.hand.${labelKey}`)}</p>
      <ul>
        {findings.map((f, k) => (
          <li key={`${f.kind} ${f.at} ${k}`} data-finding={f.kind}>
            {t(`screens.work.hand.finding.${f.kind}`)}
            {f.text === "" ? null : <code>{` ${f.text}`}</code>} <span className="nd-note">{whereOf(f)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 渡す Issue を読める人。公開のリポジトリなら、だれでも読めると添える。新しいプロジェクトにする欄も使う */
export function HandReaders({ team, isPrivate }: { team: string; isPrivate: boolean }) {
  const { t } = useI18n();
  return (
    <div data-part="hand-readers">
      <p>{t("screens.work.hand.readers", { team })}</p>
      {isPrivate ? null : (
        <p role="alert" data-part="hand-public">
          {t("screens.work.hand.public")}
        </p>
      )}
    </div>
  );
}

/** 既存のプロジェクトへ伝える欄 */
export function HandPanel({ client, io, machineId, sessionId, workRepository, workProjectId, paths, handover, ask }: HandProps) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const online = io.online();
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.hand.failed", reload: feed.reload });
  // 送信先にできるのは、見えるプロジェクトの登録したリポジトリ。ndf-home のリポジトリは選べない
  const destinations = useMemo(
    () =>
      feed.repositories
        .filter((r, k, all) => r.project_id !== workProjectId && r.github_repo.toLowerCase() !== workRepository.toLowerCase() && all.findIndex((o) => o.project_id === r.project_id && o.github_repo === r.github_repo) === k)
        .map((r) => {
          const project = feed.projects.find((p) => p.project_id === r.project_id);
          return { value: `${r.project_id} ${r.github_repo}`, projectId: r.project_id, repository: r.github_repo, team: feed.teams?.find((team) => team.team_id === project?.team_id)?.name ?? null, label: `${project?.name ?? r.project_id} — ${r.github_repo}` };
        }),
    [feed.repositories, feed.projects, feed.teams, workProjectId, workRepository],
  );
  const [chosen, setChosen] = useState("");
  const destination = destinations.find((d) => d.value === chosen) ?? null;
  const isPrivate = useRepositoryPrivate(client, destination?.projectId ?? "", destination?.repository ?? "", online);
  const [issues, setIssues] = useState<Draft[]>([EMPTY]);
  const [mvv, setMvv] = useState<Draft | null>(null);
  const texts = useMemo(() => composedTexts(issues, mvv), [issues, mvv]);
  const findings = useMemo(() => handoverFindings(texts, { workRepository, paths }), [texts, workRepository, paths]);
  // 今の値の要約。印を付けたときの要約と違えば、印は外れている
  const digest = destination === null || isPrivate === null ? null : handoverDigest({ repository: destination.repository, private: isPrivate, texts });
  const [read, setRead] = useState<string | null>(null);
  const marked = digest !== null && read === digest;
  const ready = marked && findings.blocked.length === 0 && filled(texts) && !action.busy;
  const setIssue = (k: number, next: Partial<Draft>) => setIssues((all) => all.map((d, i) => (i === k ? { ...d, ...next } : d)));
  const send = () => {
    if (!ready || destination === null || isPrivate === null) return;
    action.run("consultations.hand", { project_id: destination.projectId, repository: destination.repository, private: isPrivate, texts, read: digest }, { ids: { machine_id: machineId, session_id: sessionId } }, "screens.work.hand.sent");
  };
  const handing = handover?.state === "waiting" || handover?.state === "creating";
  return (
    <section className="nd-consult-diff" data-part="hand" aria-label={t("screens.work.hand.title")}>
      <h3>{t("screens.work.hand.title")}</h3>
      {handover === null ? null : <HandResult handover={handover} ask={ask} />}
      <p className="nd-note">{t("screens.work.hand.lead")}</p>
      {ask === null ? null : (
        <p>
          <Button onClick={() => ask(t("screens.work.hand.draftAsk", { project: destination?.label ?? t("screens.work.hand.anyProject") }))}>{t("screens.work.hand.draft")}</Button>
        </p>
      )}
      {destinations.length === 0 ? (
        <p className="nd-note" data-part="hand-no-destination">
          {t("screens.work.hand.noDestination")}
        </p>
      ) : (
        <SelectField label={t("screens.work.hand.destination")} value={chosen} options={[{ value: "", label: t("screens.work.hand.choose") }, ...destinations.map((d) => ({ value: d.value, label: d.label }))]} onChange={setChosen} />
      )}
      {destination === null ? null : isPrivate === null ? (
        <p className="nd-note">{t("screens.work.hand.checking")}</p>
      ) : (
        <HandReaders team={destination.team ?? destination.projectId} isPrivate={isPrivate} />
      )}
      {issues.map((draft, k) => (
        <fieldset key={k} data-part="hand-issue">
          <legend>{t("screens.work.hand.issue", { n: k + 1 })}</legend>
          <TextField label={t("screens.work.hand.issueTitle")} value={draft.title} maxLength={HANDOVER_TITLE_MAX} onChange={(title) => setIssue(k, { title })} />
          <TextField label={t("screens.work.hand.issueBody")} value={draft.body} maxLength={HANDOVER_BODY_MAX} multiline secret onChange={(body) => setIssue(k, { body })} />
          {issues.length === 1 ? null : <Button onClick={() => setIssues((all) => all.filter((_, i) => i !== k))}>{t("screens.work.hand.remove")}</Button>}
        </fieldset>
      ))}
      {issues.length >= HANDOVER_ISSUES_MAX ? null : (
        <p>
          <Button onClick={() => setIssues((all) => [...all, EMPTY])}>{t("screens.work.hand.add")}</Button>
        </p>
      )}
      <label>
        <input type="checkbox" checked={mvv !== null} onChange={(event) => setMvv(event.target.checked ? EMPTY : null)} /> {t("screens.work.hand.mvv")}
      </label>
      {mvv === null ? null : (
        <fieldset data-part="hand-mvv">
          <legend>{t("screens.work.hand.mvvLegend")}</legend>
          <p className="nd-note">{t("screens.work.hand.mvvNote")}</p>
          <TextField label={t("screens.work.hand.issueTitle")} value={mvv.title} maxLength={HANDOVER_TITLE_MAX} onChange={(title) => setMvv({ ...mvv, title })} />
          <TextField label={t("screens.work.hand.issueBody")} value={mvv.body} maxLength={HANDOVER_BODY_MAX} multiline secret onChange={(body) => setMvv({ ...mvv, body })} />
        </fieldset>
      )}
      <FindingList findings={findings.blocked} labelKey="blocked" />
      <FindingList findings={findings.review} labelKey="review" />
      <section data-part="hand-preview" aria-label={t("screens.work.hand.preview")}>
        <h4>{t("screens.work.hand.preview")}</h4>
        {[...(texts.mvv === null ? [] : [texts.mvv]), ...texts.issues].map((text, k) => (
          <div key={k} className="nd-scroll nd-code" tabIndex={0}>
            <pre>{`${text.title}\n\n${text.body}`}</pre>
          </div>
        ))}
      </section>
      <label>
        <input type="checkbox" data-part="hand-read" checked={marked} disabled={digest === null} onChange={(event) => setRead(event.target.checked ? digest : null)} /> {t("screens.work.hand.read")}
      </label>
      <p className="nd-consult-acts">
        <Button variant="primary" needsConnection={!online} disabled={!ready || handing} onClick={send}>
          {t("screens.work.hand.send")}
        </Button>
      </p>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </section>
  );
}

/** 最後に渡した結果。作れたら、テーマの「渡したもの」に足す案を相談で頼める */
function HandResult({ handover, ask }: { handover: Handover; ask: ((text: string) => void) | null }) {
  const { t } = useI18n();
  const links =
    handover.urls.length === 0 ? null : (
      <ul data-part="hand-urls">
        {handover.urls.map((url) => (
          <li key={url}>
            <GithubRef repo={handover.repository} number={Number(url.split("/").at(-1))}>
              {url}
            </GithubRef>
          </li>
        ))}
      </ul>
    );
  if (handover.state === "waiting" || handover.state === "creating") {
    return (
      <p role="status" data-part="hand-creating">
        {t("screens.work.hand.creating", { count: handover.count })}
      </p>
    );
  }
  return (
    <div data-part={`hand-${handover.state}`}>
      {handover.state === "created" ? (
        <p role="status">{t("screens.work.hand.created", { count: handover.urls.length })}</p>
      ) : (
        <p role="alert" data-problem={handover.problem?.code}>
          {t(reasonKey(handover.problem?.code ?? "hand_failed"))}
        </p>
      )}
      {links}
      {handover.urls.length === 0 || ask === null ? null : (
        <p>
          <Button onClick={() => ask(t("screens.work.hand.handedAsk", { urls: handover.urls.join("\n") }))}>{t("screens.work.hand.handed")}</Button>
        </p>
      )}
    </div>
  );
}

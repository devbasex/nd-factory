import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { CONSULTATION_MATERIALS_MAX } from "@nd-factory/contracts/rows/local";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { reasonKey } from "../../i18n/translate.ts";
import { machineSettingsPath, type RouteId } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { LocalSession } from "../local/local-session.tsx";
import { BLOCK_KEYS, machineChoices } from "../local/new-session.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { currentConversation } from "../local/session-list.ts";
import { DiffText } from "../shared/diff-text.tsx";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { BriefPanel } from "./brief.tsx";
import { HandPanel } from "./hand.tsx";
import { NewProjectPanel } from "./new-project.tsx";

// テーマの画面（R24）の右の、AI との相談と書く前の差分（docs/nd-factory/detail/work-repository.md の「テーマの画面での相談」）。
// 相談の AI は GitHub に書けない。差分を読んだ人が「文書に書く」を押したときだけ、nd ランタイムが、読んだコミットを push する

type ContainerRow = ListRow<"session_containers.list">;
type DiffRow = ListRow<"consultation_diffs.list">;
type Consulting = ContainerRow & { consultation: NonNullable<ContainerRow["consultation"]> };

/** 差分を読み直す間隔。nd ランタイムは 1 分ごとに作業場所を読んで送る */
const DIFF_POLL_MS = 5000;

/** テーマの相談のセッション。無ければ null @internal */
export function consultationOf(containers: readonly ContainerRow[], projectId: string, themeId: string): Consulting | null {
  return (containers.find((c) => c.project_id === projectId && c.consultation?.theme_id === themeId) as Consulting | undefined) ?? null;
}

/** 新しいテーマのフォルダ。themes/<日付>-<短い名前>。名前の区切りと空白はハイフンにする。使える名前でなければ null */
export function newThemeFolder(name: string, epochMs: number): string | null {
  const short = name
    .trim()
    .replaceAll(/[\s/\\]+/g, "-")
    .replaceAll(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
  if (short === "") return null;
  const at = new Date(epochMs);
  const date = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  return `themes/${date}-${short}`;
}

/** 「材料を足す」で選べるプロジェクト。今の自分に見えるもの（一覧に出るもの）のうち、ndf-home のリポジトリのほか @internal */
export function materialChoices(projects: readonly { project_id: string; name?: string }[], workProjectId: string): { project_id: string; name: string }[] {
  return projects.filter((p) => p.project_id !== workProjectId).map((p) => ({ project_id: p.project_id, name: p.name ?? p.project_id }));
}

/** 相談を始める。マシンと Web を使うかと、材料にするプロジェクトを選ぶ。どのマシンかに同じテーマの相談があれば、API がそれを再開する。
 * chosen は、止まった相談で前に選んだ材料 */
export function useConsultStart<R extends RouteId>(client: RouteClient<R>, io: ScreenIo, projectId: string, chosen: readonly string[] = []) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const returnTo = useLocation().pathname;
  const teamId = feed.projects.find((p) => p.project_id === projectId)?.team_id ?? null;
  // NDF の認証は読まずに選ばせる。足りなければ、準備の段階が失敗として出す
  const choices = useMemo(() => machineChoices(feed.machines, teamId, () => "unknown"), [feed.machines, teamId]);
  const [machineId, setMachineId] = useState("");
  const picked = choices.find((c) => c.machine.machine_id === machineId && c.block === null) ?? choices.find((c) => c.block === null) ?? null;
  const [web, setWeb] = useState(false);
  const projects = materialChoices(feed.projects, projectId);
  // 見えなくなったプロジェクトは、選んだままにしない
  const [materials, setMaterials] = useState<readonly string[]>(chosen);
  const selected = materials.filter((id) => projects.some((p) => p.project_id === id));
  const toggle = (id: string, on: boolean) => setMaterials(on ? [...selected, id] : selected.filter((m) => m !== id));
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.consult.failed", reload: feed.reload });
  const start = (themeId: string, folder: string | null, onStarted?: () => void) => {
    if (picked === null || action.busy) return;
    const values = { theme_id: themeId, machine_id: picked.machine.machine_id, web, materials: selected, ...(folder === null ? {} : { folder }) };
    action.run("consultations.create", values, { ids: { project_id: projectId } }, "screens.work.consult.started", () => onStarted?.());
  };
  const fields = (
    <div data-part="consult-start">
      {choices.length === 0 ? (
        <p className="nd-note" data-part="consult-no-machine">
          {t("screens.work.consult.noMachine")} <Link to={machineSettingsPath(undefined)}>{t("screens.work.consult.machines")}</Link>
        </p>
      ) : (
        <SelectField
          label={t("screens.work.consult.machine")}
          value={picked?.machine.machine_id ?? ""}
          options={choices.map((c) => ({ value: c.machine.machine_id, label: c.block === null ? c.machine.name : `${c.machine.name}（${t(BLOCK_KEYS[c.block])}）`, disabled: c.block !== null }))}
          onChange={setMachineId}
        />
      )}
      {choices.length > 0 && picked === null ? (
        <p className="nd-note">
          <Link to={machineSettingsPath(choices[0]?.machine.machine_id)}>{t("screens.work.consult.machines")}</Link>
        </p>
      ) : null}
      <label>
        <input type="checkbox" checked={web} onChange={(event) => setWeb(event.target.checked)} /> {t("screens.work.consult.web")}
      </label>
      {web ? <p className="nd-note">{t("screens.work.consult.webNote")}</p> : null}
      {projects.length === 0 ? null : (
        <fieldset data-part="consult-materials">
          <legend>{t("screens.work.consult.materials")}</legend>
          <p className="nd-note">{t("screens.work.consult.materialsNote", { max: String(CONSULTATION_MATERIALS_MAX) })}</p>
          {projects.map((p) => (
            <label key={p.project_id}>
              <input type="checkbox" checked={selected.includes(p.project_id)} disabled={!selected.includes(p.project_id) && selected.length >= CONSULTATION_MATERIALS_MAX} onChange={(event) => toggle(p.project_id, event.target.checked)} /> {p.name}
            </label>
          ))}
        </fieldset>
      )}
      <p className="nd-note">{t("screens.work.consult.kept")}</p>
    </div>
  );
  return { start, fields, ready: picked !== null && !action.busy, action };
}

// work は、既存のプロジェクトへ伝える欄の検査に使う、ndf-home のリポジトリとテーマのパス。テーマを読めていなければ null で、欄を出さない
type PaneProps = { client: RouteClient<"R24">; io: ScreenIo; frame: FrameState; self: string | null; projectId: string; themeId: string; onPushed: () => void; work: { repository: string; paths: readonly string[] } | null };

/** 相談の欄。始める前・準備の間・動いている間で出し分ける */
export function ConsultPane({ client, io, frame, self, projectId, themeId, onPushed, work }: PaneProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const consulting = consultationOf(feed.containers, projectId, themeId);
  const starter = useConsultStart(client, io, projectId, consulting?.consultation.materials ?? []);
  const online = io.online();
  if (consulting === null || consulting.state === "stopped" || consulting.state === "failed") {
    return (
      <div data-part="consult" data-consult-state={consulting?.state ?? "none"}>
        <p>{t(consulting === null ? "screens.work.consult.lead" : "screens.work.consult.stopped")}</p>
        {consulting?.problem == null ? null : (
          <p role="alert" data-problem={consulting.problem.code}>
            {t(reasonKey(consulting.problem.code))}
          </p>
        )}
        {starter.fields}
        <p>
          <Button variant="primary" needsConnection={!online} disabled={!starter.ready} onClick={() => starter.start(themeId, null)}>
            {t(consulting === null ? "screens.work.consult.start" : "screens.work.consult.resume")}
          </Button>
        </p>
        <ActionNotes action={starter.action} online={online} />
        <AskDialog action={starter.action} />
      </div>
    );
  }
  if (consulting.state !== "running") {
    return (
      <div data-part="consult" data-consult-state={consulting.state}>
        <WorkingNote label={t("screens.work.consult.preparing")} />
      </div>
    );
  }
  const conversation = currentConversation(feed.rows.map(({ row }) => row), { machine_id: consulting.machine_id, container_id: consulting.session_id });
  return (
    <div data-part="consult" data-consult-state="running">
      <MaterialsNote consulting={consulting} />
      <DiffPanel client={client} io={io} consulting={consulting} onPushed={onPushed} />
      {work === null ? null : <Hand client={client} io={io} consulting={consulting} conversation={conversation?.session_id ?? null} projectId={projectId} work={work} teams={frame.teams} />}
      {conversation === null ? (
        <WorkingNote label={t("screens.work.consult.opening")} />
      ) : (
        // 相談の会話は、手元の会話（R17）と同じ部品で読み書きする。テーマの画面の表は、R17 の操作をすべて含む
        <LocalSession client={client as unknown as RouteClient<"R17">} io={io} frame={frame} machineId={consulting.machine_id} containerId={consulting.session_id} sessionId={conversation.session_id} self={self} />
      )}
    </div>
  );
}

/** 既存のプロジェクトへ伝える欄・新しいプロジェクトにする欄・説明の資料にする欄。案を頼む文は、相談の会話へ送る */
function Hand({ client, io, consulting, conversation, projectId, work, teams }: { client: RouteClient<"R24">; io: ScreenIo; consulting: Consulting; conversation: string | null; projectId: string; work: { repository: string; paths: readonly string[] }; teams: FrameState["teams"] }) {
  const returnTo = useLocation().pathname;
  const { machine_id, session_id } = consulting;
  const asking = useSettingsAction(client, io, { returnTo, failed: "screens.work.hand.askFailed" });
  const ask = conversation === null ? null : (text: string) => asking.run("local_inputs.create", { question_id: null, answers: [text] }, { ids: { machine_id, container_id: session_id, session_id: conversation } }, "screens.work.hand.asked");
  return (
    <>
      <HandPanel client={client} io={io} machineId={machine_id} sessionId={session_id} workRepository={work.repository} workProjectId={projectId} paths={work.paths} handover={consulting.consultation.handover ?? null} ask={ask} />
      <NewProjectPanel client={client} io={io} machineId={machine_id} sessionId={session_id} teams={teams} workRepository={work.repository} paths={work.paths} handover={consulting.consultation.handover ?? null} />
      <BriefPanel ask={ask} busy={asking.busy} />
      <ActionNotes action={asking} online={io.online()} />
      <AskDialog action={asking} />
    </>
  );
}

/** 相談に足した材料と、いつの写しか。写しは始めたときと再開したときに読むので、その時刻を出す */
function MaterialsNote({ consulting }: { consulting: Consulting }) {
  const { t, locale, timeZone } = useI18n();
  const feed = useContext(SessionFeedContext);
  const materials = consulting.consultation.materials ?? [];
  if (materials.length === 0) return null;
  const names = materials.map((id) => feed.projects.find((p) => p.project_id === id)?.name ?? id).join("、");
  const at = formatDateTime(consulting.resumed_at ?? consulting.created_at, { locale, timeZone });
  return (
    <p className="nd-note" data-part="consult-materials-read">
      {t("screens.work.consult.materialsRead", { names, at })}
    </p>
  );
}

const firstItems = <T,>(reply: Awaited<ReturnType<RouteClient<"R24">["call"]>>): readonly T[] | null => {
  if (reply.kind !== "response" || !reply.result.ok) return null;
  const first = reply.result.results[0] as { ok: boolean; items?: readonly T[] } | undefined;
  return first?.ok === true ? (first.items ?? []) : null;
};

/** 書く前の差分。「文書に書く」は、読んだ差分のコミットだけを push する。「まだ決めない」は、同じコミットの間は畳む */
function DiffPanel({ client, io, consulting, onPushed }: { client: RouteClient<"R24">; io: ScreenIo; consulting: Consulting; onPushed: () => void }) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const online = io.online();
  const { machine_id, session_id } = consulting;
  const [diff, setDiff] = useState<DiffRow | null | "loading">("loading");
  const read = useCallback(async () => {
    const rows = firstItems<DiffRow>(await client.call("consultation_diffs.list", [{ machine_id, session_id }]));
    if (rows === null) throw new Error("read");
    setDiff(rows[0] ?? null);
  }, [client, machine_id, session_id]);
  useForegroundPolling(read, DIFF_POLL_MS);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.consult.failed", reload: () => void read().catch(() => {}) });
  const [held, setHeld] = useState<string | null>(null);
  const push = consulting.consultation.push;
  // 書けたら、テーマの文書を読み直す
  const pushed = push?.state === "pushed" ? push.commit : null;
  useEffect(() => {
    if (pushed !== null) onPushed();
  }, [pushed, onPushed]);

  if (diff === "loading") return null;
  const current = diff !== null && push?.commit === diff.commit ? push : diff === null ? push : null;
  const status =
    current?.state === "pushing" ? (
      <p role="status" data-part="consult-pushing">
        {t("screens.work.consult.pushing")}
      </p>
    ) : current?.state === "pushed" ? (
      <p role="status" data-part="consult-pushed">
        {t("screens.work.consult.pushed")}
      </p>
    ) : current?.state === "failed" && current.problem !== null ? (
      <p role="alert" data-part="consult-push-failed" data-problem={current.problem.code}>
        {t(reasonKey(current.problem.code))}
      </p>
    ) : null;
  if (diff === null || current?.state === "pushed" || current?.state === "pushing") {
    return (
      <section className="nd-consult-diff" data-part="consult-diff" data-diff="none">
        {status ?? <p className="nd-note">{t("screens.work.consult.noDiff")}</p>}
      </section>
    );
  }
  if (held === diff.commit) {
    return (
      <section className="nd-consult-diff" data-part="consult-diff" data-diff="held">
        <p className="nd-note">
          {t("screens.work.consult.held")} <Button onClick={() => setHeld(null)}>{t("screens.work.consult.readAgain")}</Button>
        </p>
      </section>
    );
  }
  const blocked = diff.behind || !diff.complete;
  return (
    <section className="nd-consult-diff" data-part="consult-diff" data-diff={diff.commit} aria-label={t("screens.work.consult.diff")}>
      <h3>{t("screens.work.consult.diffLead")}</h3>
      {status}
      {diff.behind ? (
        <p role="alert" data-part="consult-behind">
          {t("screens.work.consult.behind")}
        </p>
      ) : null}
      {diff.complete ? null : (
        <p role="alert" data-part="consult-incomplete">
          {t("screens.work.consult.incomplete")}
        </p>
      )}
      {diff.files.map((file) => (
        <section key={file.path} data-file={file.path}>
          <h4>
            {file.path} <span className="nd-note">{t(`screens.work.consult.change.${file.change}`)}</span>
          </h4>
          {file.patch === null ? (
            <p className="nd-note">{t(diff.complete ? "screens.work.consult.binary" : "screens.work.consult.cut")}</p>
          ) : (
            <div className="nd-scroll nd-code" tabIndex={0}>
              <pre data-diff="">
                <DiffText text={file.patch} />
              </pre>
            </div>
          )}
        </section>
      ))}
      <p className="nd-consult-acts">
        <Button variant="primary" needsConnection={!online} disabled={blocked || action.busy} onClick={() => action.run("consultations.push", { commit: diff.commit }, { ids: { machine_id, session_id } }, "screens.work.consult.pushSent")}>
          {t("screens.work.consult.write")}
        </Button>
        <Button disabled={action.busy} onClick={() => setHeld(diff.commit)}>
          {t("screens.work.consult.notYet")}
        </Button>
      </p>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </section>
  );
}
